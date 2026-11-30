import fs from 'fs';
import path from 'path';
import { log, findRouteValue } from './customUtils';
import AdmZip from 'adm-zip';
import type { RailNetwork } from './railNetwork';
import { TripSimulator, staticGTFSQuery, BlockSequence, GTFSStopRecord } from './gtfsTimetable';
import { calculateDistance } from './trainPairs';
import { Worker, parentPort, workerData } from 'worker_threads';
import { HeaderGenerator, getAPIVersionName } from './headerGenerator';
import { type TrackBlockMap, platformServesStop } from './trackBlocks';

export function parseCSVLine(line: string): string[] {
    const values: string[] = [];
    let value = '';
    let quoted = false;

    for (let index = 0; index < line.length; index++) {
        const character = line[index];
        if (character === '"') {
            if (quoted && line[index + 1] === '"') {
                value += '"';
                index++;
            } else {
                quoted = !quoted;
            }
        } else if (character === ',' && !quoted) {
            values.push(value);
            value = '';
        } else {
            value += character;
        }
    }

    values.push(value);
    return values;
}

/**
 * A highly optimized synchronous CSV parser designed for loading entire GTFS files into memory.
 * Uses native string splitting for massive speed gains over comprehensive stream parsers.
 * 
 * @param filePath The path to the CSV file to parse
 * @returns An array of parsed objects
 */
export function parseGTFSFileSync<T = Record<string, string>>(filePath: string): T[] {
    if (!fs.existsSync(filePath)) {
        throw new Error(`GTFS file not found: ${filePath}`);
    }

    const allText = fs.readFileSync(filePath, 'utf8');
    const lines = allText.split(/\r?\n/);
    if (lines.length === 0 || !lines[0]) return [];

    // Parse headers, strip BOM and quotes
    const headers = parseCSVLine(lines[0].replace(/^\uFEFF/, ''));
    const results: T[] = [];

    for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line || line.trim() === '') continue;

        const values = parseCSVLine(line);
        const record: Record<string, string> = {};

        for (let j = 0; j < headers.length; j++) {
            const header = headers[j];
            if (header !== undefined) {
                record[header] = values[j]?.replace(/^"|"$/g, '') || '';
            }
        }

        results.push(record as unknown as T);
    }

    return results;
}

/**
 * A highly optimized synchronous parser specifically for mapping stop_times to a predefined set of trips.
 * Uses early-break optimizations and substring matching for maximum performance.
 * 
 * @param filePath The path to the stop_times.txt file
 * @param tripMap A Map of trip_id to an object containing a stop_times array
 */
export function parseStopTimesForTripsSync<T>(
    filePath: string,
    tripMap: Map<string, { stop_times?: T[] }>
): void {
    const allText = fs.readFileSync(filePath, 'utf8');
    const firstLineEnd = allText.search(/\r?\n/);
    if (firstLineEnd === -1) return;
    const headerLine = allText.slice(0, firstLineEnd);
    const headers = parseCSVLine(headerLine.replace(/^\uFEFF/, ''));

    let activeTripsLeft = tripMap.size;

    let lineStart = firstLineEnd + (allText[firstLineEnd] === '\r' ? 2 : 1);
    while (lineStart < allText.length) {
        const lineEnd = allText.indexOf('\n', lineStart);
        const end = lineEnd === -1 ? allText.length : lineEnd;
        const line = allText.slice(lineStart, end).replace(/\r$/, '');
        lineStart = lineEnd === -1 ? allText.length : lineEnd + 1;
        if (!line) continue;
        const firstComma = line.indexOf(',');
        if (firstComma === -1) continue;

        // Extract just the trip_id using substring (very fast!)
        let tripId = line.substring(0, firstComma);
        if (tripId.startsWith('"')) tripId = tripId.slice(1, -1);

        const trip = tripMap.get(tripId);
        if (trip) {
            if (trip.stop_times!.length === 0) activeTripsLeft--;

            // Extremely cheap array mapping compared to full csv-parse!
            const values = parseCSVLine(line);
            const record: Record<string, string> = {};
            for (let j = 0; j < headers.length; j++) {
                const header = headers[j];
                if (header !== undefined) {
                    const value = values[j]?.replace(/^"|"$/g, '');
                    if (value !== undefined) {
                        record[header] = value;
                    }
                }
            }
            trip.stop_times!.push(record as unknown as T);
        } else if (!tripMap.has(tripId) && activeTripsLeft === 0) {
            break; // We've moved past all our needed sequentially grouped trips!
        }
    }
}

/**
 * Extracts a zip archive to a destination path.
 * 
 * @param zipPath Path to the zip file
 * @param unzipPath Directory where contents will be extracted
 * @param clearDestination Whether to delete the destination folder before unzipping
 * @param deleteZip Whether to delete the original zip file after successful extraction
 */
export function unzipArchive(zipPath: string, unzipPath: string, clearDestination: boolean = true, deleteZip: boolean = true): void {
    if (clearDestination) {
        if (fs.existsSync(unzipPath)) {
            // Delete existing unzipped files if they exist
            fs.rmSync(unzipPath, { recursive: true, force: true });
        }
    }

    // Ensure the unzip directory exists
    if (!fs.existsSync(unzipPath)) {
        fs.mkdirSync(unzipPath, { recursive: true });
    }

    const zip = new AdmZip(zipPath);
    zip.extractAllTo(unzipPath, true); // Overwrite existing files if they exist

    if (deleteZip && fs.existsSync(zipPath)) {
        // Delete the zip file after unzipping to save space
        fs.unlinkSync(zipPath);
    }
}

/**
 * Recursively calculates the total size of a folder in bytes.
 */
export function getFolderSize(folderPath: string): number {
    let totalSize = 0;
    if (!fs.existsSync(folderPath)) return 0;

    for (const item of fs.readdirSync(folderPath)) {
        const itemPath = path.join(folderPath, item);
        const stats = fs.statSync(itemPath);
        totalSize += stats.isDirectory() ? getFolderSize(itemPath) : stats.size;
    }

    return totalSize;
}

interface TimetableBlockOccupancy {
    blockNumber: number;
    startTime: number;
    endTime: number;
}

function getTimetableOccupancies(sequence: BlockSequence): TimetableBlockOccupancy[] {
    const startTime = sequence.startTimes[0];
    if (startTime === undefined) return [];

    const occupancies: TimetableBlockOccupancy[] = [];
    for (let index = 0; index < sequence.blocks.length - 1; index++) {
        const block = sequence.blocks[index];
        const nextBlock = sequence.blocks[index + 1];
        if (!block || !nextBlock || block.blockNumber === 0) continue;

        occupancies.push({
            blockNumber: block.blockNumber,
            startTime: startTime + block.offsetSeconds,
            endTime: startTime + nextBlock.offsetSeconds
        });
    }

    return occupancies;
}

function applyTimetableAlternativeBlocks(
    sequence: BlockSequence,
    acceptedOccupancies: TimetableBlockOccupancy[],
    trackBlocks: RailNetwork['trackBlocks']
): void {
    if (!trackBlocks) return;

    const startTime = sequence.startTimes[0];
    if (startTime === undefined) return;

    for (let index = 0; index < sequence.blocks.length - 1; index++) {
        const block = sequence.blocks[index];
        const nextBlock = sequence.blocks[index + 1];
        if (!block || !nextBlock || block.blockNumber === 0) continue;

        const start = startTime + block.offsetSeconds;
        const end = startTime + nextBlock.offsetSeconds;
        const conflicts = acceptedOccupancies.some(occupancy =>
            occupancy.blockNumber === block.blockNumber &&
            occupancy.startTime < end &&
            occupancy.endTime > start
        );

        if (conflicts) {
            const alternativeBlock = trackBlocks.get(block.blockNumber)?.altBlock;
            if (alternativeBlock !== undefined) block.blockNumber = alternativeBlock;
        }
    }
}

function applyTimetableOverrides(
    sequence: BlockSequence,
    overrides: RailNetwork['config']['timetableOverrides']
): void {
    if (!overrides || !sequence.routeId) return;

    const targetBlock = overrides.routeTerminalBlocks[sequence.routeId];
    if (targetBlock === undefined) return;

    const terminalBlocks = new Set(overrides.terminalBlocks);
    const firstBlockIndex = sequence.blocks.findIndex(block => block.blockNumber !== 0);
    if (firstBlockIndex !== -1 && terminalBlocks.has(sequence.blocks[firstBlockIndex]!.blockNumber)) {
        let firstRunEnd = firstBlockIndex;
        while (firstRunEnd + 1 < sequence.blocks.length &&
            terminalBlocks.has(sequence.blocks[firstRunEnd + 1]!.blockNumber)) {
            firstRunEnd++;
        }

        sequence.blocks[firstBlockIndex]!.blockNumber = targetBlock;
        sequence.blocks.splice(firstBlockIndex + 1, firstRunEnd - firstBlockIndex);
    }

    const lastBlockIndex = sequence.blocks.reduce(
        (lastIndex, block, index) => block.blockNumber !== 0 ? index : lastIndex,
        -1
    );
    if (lastBlockIndex !== -1 && terminalBlocks.has(sequence.blocks[lastBlockIndex]!.blockNumber)) {
        let lastRunStart = lastBlockIndex;
        while (lastRunStart > 0 && terminalBlocks.has(sequence.blocks[lastRunStart - 1]!.blockNumber)) {
            lastRunStart--;
        }

        sequence.blocks[lastBlockIndex]!.blockNumber = targetBlock;
        sequence.blocks.splice(lastRunStart, lastBlockIndex - lastRunStart);
    }

    // Replacing a terminal platform can make adjacent entries refer to the same block.
    sequence.blocks = sequence.blocks.filter((block, index, blocks) =>
        index === 0 || block.blockNumber !== blocks[index - 1]!.blockNumber
    );
}

/**
 * Finds the platform blocks a trip actually stops at.
 * Stop times with no pickup and no drop-off are skipped. Each remaining stop time maps to at most one platform,
 * chosen as the earliest on the trip's block path that comes after the previous stop.
 */
function findStopBlocks(
    trip: { stop_times?: { stop_id: string; pickup_type?: string; drop_off_type?: string }[] },
    trackBlocks: TrackBlockMap,
    tripBlocks: { blockNumber: number }[]
): { blockNumber: number; stopId: string; }[] {
    const pathIndex = new Map<number, number>();
    tripBlocks.forEach((block, index) => {
        if (!pathIndex.has(block.blockNumber)) pathIndex.set(block.blockNumber, index);
    });

    const stopBlocks: { blockNumber: number; stopId: string; }[] = [];
    let lastIndex = -1;
    for (const stopTime of trip.stop_times ?? []) {
        if (stopTime.pickup_type === '1' && stopTime.drop_off_type === '1') continue;

        let best: { blockNumber: number; index: number } | undefined;
        for (const block of trackBlocks.values()) {
            if (/\bto\b/.test(block.name ?? '')) continue;
            for (const platform of block.platforms ?? []) {
                const index = pathIndex.get(platform.blockNumber);
                if (index === undefined || index <= lastIndex || !platformServesStop(platform, stopTime.stop_id)) continue;
                if (!best || index < best.index) best = { blockNumber: platform.blockNumber, index };
            }
        }

        if (best) {
            stopBlocks.push({ blockNumber: best.blockNumber, stopId: stopTime.stop_id });
            lastIndex = best.index;
        }
    }
    return stopBlocks;
}

/**
 * Downloads a static GTFS file and saves it to the given destination path.
 * 
 * @param id The the three letter city id (Used for logging)
 * @param url The URL of the static GTFS zip file to download
 * @param keyHeader (Optional) API key header name
 * @param key (Optional) API key
 * 
 * @returns A promise that resolves to true if the static GTFS data if downloaded, or false if it is up-to-date or failed
 */
export async function downloadStaticGTFS(id: string, url: string, fetchIntervalDays: number, keyHeader?: string, key?: string): Promise<boolean> {
    try {
        const zipPath = path.resolve(__dirname, 'cache', id, 'gtfsStatic.zip');
        const unzipPath = path.resolve(__dirname, 'cache', id, 'gtfsStatic');

        // Check if folder already exists and is recent enough based on fetchIntervalDays
        if (fs.existsSync(unzipPath)) {
            const folderStats = fs.statSync(unzipPath);
            const folderLastModifiedMs = Date.now() - folderStats.mtimeMs;
            const maxAgeMs = fetchIntervalDays * 24 * 60 * 60 * 1000;

            if (folderLastModifiedMs < maxAgeMs) {
                // log(id, `Static GTFS data is ${(folderLastModifiedMs / (1000 * 60 * 60)).toFixed(0)} hours old (skipping download).`);
                return false; // File is recent enough, skip download
            }
        }
        log(id, `Downloading static GTFS data from ${url}...`);

        const headers = new Headers();
        if (keyHeader && key) {
            headers.append(keyHeader, key);
        }

        const response = await fetch(url, { headers });

        if (!response.ok) {
            throw new Error(`Failed to download static GTFS: ${response.status} ${response.statusText}`);
        }

        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        // Ensure the directory exists
        const dir = path.dirname(zipPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        // Delete existing file if it exists
        if (fs.existsSync(zipPath)) {
            fs.unlinkSync(zipPath);
        }

        fs.writeFileSync(zipPath, buffer);

        // Unzip the main downloaded GTFS file
        unzipArchive(zipPath, unzipPath, true, true);

        // Iterate through each extracted folder and unzip 'google_transit.zip' if present
        const extractedItems = fs.readdirSync(unzipPath);
        for (const item of extractedItems) {
            const innerFolderPath = path.join(unzipPath, item);
            if (fs.statSync(innerFolderPath).isDirectory()) {
                const innerZipPath = path.join(innerFolderPath, 'google_transit.zip');
                if (fs.existsSync(innerZipPath)) {
                    log(id, `Unzipping nested archive: ${item}/google_transit.zip...`);
                    // Extract in-place, do not clear the destination folder, delete the inner zip afterwards
                    unzipArchive(innerZipPath, innerFolderPath, false, true);
                }
            }
        }

        const gtfsSizeMB = (getFolderSize(unzipPath) / (1024 * 1024)).toFixed(0);
        log(id, `Successfully downloaded and unzipped GTFS static data (${gtfsSizeMB} MiB)`);

        return true;
    } catch (error) {
        log(id, `Error downloading or unzipping static GTFS data: ${(error as Error).message}`);
        return false;
    }
}

export interface TimetableInput {
    id: string;
    config: RailNetwork['config'];
    trackBlocks: RailNetwork['trackBlocks'];
}

export function generateTimetable(network: TimetableInput): void {
    // Hardcoded for now, can be parameterized later
    // let selectedDate = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
    const selectedDate = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString().slice(0, 10).replace(/-/g, '');

    const configuredAgencyFolders = network.config.GTFSStaticAPI?.agencyFolders;
    const gtfsFolders = configuredAgencyFolders && configuredAgencyFolders.length > 0 ? configuredAgencyFolders : [''];

    console.time(`Generated Timetable for ${network.id} on date: ${selectedDate}`);

    const gtfsStaticPath = path.resolve(__dirname, 'cache', network.id, 'gtfsStatic');
    const blockSequences: BlockSequence[] = [];
    const blockBearingCounts = new Map<number, number[]>();
    const acceptedOccupancies: TimetableBlockOccupancy[] = [];
    const stopsById = new Map<string, GTFSStopRecord>();

    for (const gtfsFolder of gtfsFolders) {
        const gtfsFolderPath = path.resolve(gtfsStaticPath, gtfsFolder);
        const gtfsQuery = new staticGTFSQuery(gtfsFolderPath);

        try {
            const allStops = gtfsQuery.getAllStops();
            for (const [stopId, stop] of allStops) stopsById.set(stopId, stop);
            const routes = gtfsQuery.getAllRoutes();
            const colors = network.config.LEDRailsAPI.colors;
            const resolveRouteColor = (routeId: string): [number, number, number] | undefined => {
                const direct = findRouteValue(routeId, colors);
                if (direct !== undefined) return direct;
                const aliasKeys = network.config.LEDRailsAPI.staticRouteColorKeys ?? {};
                const shortName = routes.get(routeId)?.route_short_name;
                const aliasKey = findRouteValue(routeId, aliasKeys) ?? (shortName ? aliasKeys[shortName] : undefined);
                return aliasKey ? colors[aliasKey] : undefined;
            };

            const trips = gtfsQuery.getTripsByDate(selectedDate).filter(trip =>
                resolveRouteColor(trip.route_id) !== undefined
            );

            if (trips.length > 0) {
                // Get stop times for ALL of our trips concurrently in one fast parse
                gtfsQuery.getStopTimesForMultipleTrips(trips);
                trips.sort((a, b) => {
                    const aStart = a.stop_times?.[0]?.departure_time ?? '';
                    const bStart = b.stop_times?.[0]?.departure_time ?? '';
                    return aStart.localeCompare(bStart) || a.trip_id.localeCompare(b.trip_id);
                });

                const shapeIds = new Set(
                    trips
                        .map(trip => trip.shape_id)
                        .filter((shapeId): shapeId is string => shapeId.length > 0)
                );
                let allShapes = gtfsQuery.getAllShapes(shapeIds);

                // Keep a copy of the original shapes for debugging purposes
                // const originalShapes = new Map(allShapes);

                const simulator = new TripSimulator(blockBearingCounts);

                // remove appendages from shapes
                for (const shape of allShapes.values()) {
                    shape.points = simulator.removeShapeAppendages(shape.points);
                }

                allShapes = simulator.reduceShapes(allShapes);

                const uniqueTripPatterns = new Set<string>();
                for (const trip of trips) {
                    const route = trip?.route_id;
                    const tripColor = resolveRouteColor(route);

                    if (tripColor) {
                        const shape = allShapes.get(trip.shape_id);
                        if (!shape) continue;
                        uniqueTripPatterns.add(`${trip.route_id}:${shape.shape_id}:${trip.stop_times?.map(stop => stop.stop_id).join('|') ?? ''}`);
                        // console.log(`Processing trip ${trip.trip_id} on route ${route}`);

                        const pointTimings = simulator.derivePointTimings(
                            trip,
                            shape,
                            allStops,
                            network.config.processingOptions.timetableDwellTimeSeconds ?? 30
                        );

                        let speed = 0;
                        // Check if at any point this trip goes unrealistically fast between shape points and log a warning if so (which may indicate an issue with the shape or stop mapping)
                        for (let i = 1; i < pointTimings.length; i++) {
                            const prevPoint = pointTimings[i - 1];
                            const currPoint = pointTimings[i];
                            if (!prevPoint || !currPoint) continue;
                            const distance = calculateDistance(prevPoint?.shape_pt_lat, prevPoint?.shape_pt_lon, currPoint?.shape_pt_lat, currPoint?.shape_pt_lon); // Assuming haversineDistance is a function that calculates distance in meters
                            const time = currPoint.estimated_time_seconds - prevPoint.estimated_time_seconds;
                            const newSpeed = distance / 1000 / (time / 3600); // Convert meters to kilometers and calculate speed in km/h
                            if (time > 2 && distance > 100) {
                                speed = (speed * 0.9) + (newSpeed * 0.1); // Smooth speed calculation to avoid false positives from single bad points
                            }

                            if (speed > 210) {
                                console.warn(`⚠️ ${trip.route_id} exceeds 210km/h (${speed.toFixed(0)} km/h).`);
                            }
                        }

                        if (!network.trackBlocks) throw new Error(`Cannot map trips to blocks for ${network.id}: track blocks are not loaded`);
                        const newBlockSequence = simulator.mapPointsToBlocks(trip, pointTimings, network.trackBlocks, tripColor);
                        const firstStop = trip.stop_times?.[0];
                        const lastStop = trip.stop_times?.[trip.stop_times.length - 1];
                        newBlockSequence.routeId = trip.route_id;
                        const routeShortName = routes.get(trip.route_id)?.route_short_name;
                        if (routeShortName) newBlockSequence.routeShortName = routeShortName;
                        newBlockSequence.routeLongName = routes.get(trip.route_id)?.route_long_name || trip.route_id;
                        const startStation = firstStop ? allStops.get(firstStop.stop_id)?.stop_name : undefined;
                        const endStation = lastStop ? allStops.get(lastStop.stop_id)?.stop_name : undefined;
                        if (startStation) newBlockSequence.startStation = startStation;
                        if (endStation) newBlockSequence.endStation = endStation;

                        applyTimetableOverrides(newBlockSequence, network.config.timetableOverrides);
                        newBlockSequence.stopBlocks = network.trackBlocks ? findStopBlocks(trip, network.trackBlocks, newBlockSequence.blocks) : [];

                        // Skip if the newBlockSequence has no blocks
                        if (newBlockSequence.blocks.length === 0) {
                            console.warn(`⚠️  Trip ${trip.trip_id} has no blocks mapped and will be skipped. ${newBlockSequence.blocks}`);
                            // simulator.shapesWithIssues.push(trip.shape_id);
                            continue;
                        }

                        applyTimetableAlternativeBlocks(newBlockSequence, acceptedOccupancies, network.trackBlocks);
                        acceptedOccupancies.push(...getTimetableOccupancies(newBlockSequence));

                        // Check if an equivalent block map already exists (ignoring start times) and if so, merge the start times together instead of creating a duplicate entry
                        let foundMatch = false;
                        for (const existingMap of blockSequences) {
                            if (existingMap.routeId === newBlockSequence.routeId &&
                                existingMap.blocks.length === newBlockSequence.blocks.length &&
                                existingMap.color.join(',') === newBlockSequence.color.join(',')) {

                                const blocksMatch = existingMap.blocks.every((existingBlock, j) => {
                                    const newBlock = newBlockSequence.blocks[j];
                                    return newBlock !== undefined
                                        && existingBlock.blockNumber === newBlock.blockNumber
                                        && existingBlock.offsetSeconds === newBlock.offsetSeconds;
                                });

                                if (blocksMatch) {
                                    existingMap.startTimes.push(...newBlockSequence.startTimes);
                                    existingMap.startTimes.sort((a, b) => a - b); // Keep times chronological
                                    foundMatch = true;
                                    break;
                                }
                            }
                        }

                        if (!foundMatch) {
                            blockSequences.push(newBlockSequence);

                            // let index = 0;
                            // for (const mapping of newBlockSequence.blocks) {
                            //     const nextOffset = newBlockSequence.blocks[index + 1]?.offsetSeconds;
                            //     const timeInBlock = nextOffset === undefined ? 0 : nextOffset - mapping.offsetSeconds;
                            //     if (timeInBlock < 4 && mapping.blockNumber !== -1) { // Warn if the train is estimated to be in this block for less than 4 seconds (excluding the exit block)
                            //         if (!simulator.shapesWithIssues.includes(trip.shape_id)) {
                            //             simulator.shapesWithIssues.push(trip.shape_id);
                            //             console.log(`⚠️  Shape ${trip.shape_id} from ${trip.trip_id} has a block (${mapping.blockNumber}) with very short estimated time (${timeInBlock}s).`);
                            //         }
                            //     }
                            //     index++;
                            // }

                            // // Check if the newTripMap has blocks numbers repeated more than once and log a warning
                            // const blockCountMap: Record<number, number> = {};
                            // for (const mapping of newBlockSequence.blocks) {
                            //     if (mapping.blockNumber !== -1) {
                            //         blockCountMap[mapping.blockNumber] = (blockCountMap[mapping.blockNumber] || 0) + 1;
                            //     }
                            // }
                            // for (const [blockNumber, count] of Object.entries(blockCountMap)) {
                            //     if (count > 1) {
                            //         if (!simulator.shapesWithIssues.includes(trip.shape_id)) {
                            //             simulator.shapesWithIssues.push(trip.shape_id);
                            //             console.log(`⚠️  Shape ${trip.shape_id} from ${trip.trip_id} has block ${blockNumber} repeated ${count} times`);
                            //         }
                            //     }
                            // }
                        }
                    }
                }

                // Generate a map of all shapes with issues for visual debugging
                // generateIssueShapesMap(estimator.shapesWithIssues, originalShapes, allShapes, gtfsFolderPath);

            } else {
                console.warn(`No trips found for ${network.id} ${selectedDate}. Bypassing extraction logic.`);
            }
        } catch (err) {
            console.error(`Failed to parse GTFS calendar/trips for ${network.id}:`, err);
            throw err;
        }
    }

    // Save blockSequences to a JSON file for debugging
    // const outputPath = path.resolve(gtfsStaticPath, 'blockSequences.json');
    // fs.writeFileSync(outputPath, JSON.stringify({ blockSequences: blockSequences }, null, 2), 'utf8');

    const timetableDir = path.resolve(__dirname, 'cache', network.id, 'timetable');
    fs.mkdirSync(timetableDir, { recursive: true });
    for (const apiVersion of network.config.LEDRailsAPI.APIVersions) {
        const versionName = getAPIVersionName(apiVersion.version);
        const generator = new HeaderGenerator(path.join(timetableDir, `${network.id}_${versionName}_Timetable.h`));
        generator.generate(blockSequences, network.trackBlocks, apiVersion.blockRemap);
        new HeaderGenerator(path.join(timetableDir, `timetable_${versionName}.json`))
            .generateJson(blockSequences, network.trackBlocks, selectedDate, stopsById, apiVersion.blockRemap);
        new HeaderGenerator(path.join(timetableDir, `block_bearings_${versionName}.json`))
            .generateBlockBearingsJson(blockBearingCounts, selectedDate, apiVersion.blockRemap);
        new HeaderGenerator(path.join(timetableDir, `block_directions_${versionName}.json`))
            .generateBlockDirectionsJson(blockBearingCounts, selectedDate, apiVersion.blockRemap);
    }

    // Log time taken and bun memory usage after generating the timetable
    console.timeEnd(`Generated Timetable for ${network.id} on date: ${selectedDate}`);
    console.log(`Total Memory allocated: ${(process.memoryUsage().rss / 1024 / 1024).toFixed(0)} MB`);

    return;
}

/**
 * Runs generateTimetable on a worker thread so the main event loop keeps serving realtime updates.
 */
export function generateTimetableInWorker(network: TimetableInput): Promise<void> {
    return new Promise((resolve, reject) => {
        // Pass only plain data: a RailNetwork holds live API objects that cannot be structured-cloned.
        const input: TimetableInput = { id: network.id, config: network.config, trackBlocks: network.trackBlocks };
        const worker = new Worker(__filename, { workerData: input });
        worker.once('message', (message: { error?: string }) => {
            worker.terminate();
            if (message.error) reject(new Error(message.error));
            else resolve();
        });
        worker.once('error', reject);
        worker.once('exit', (code) => reject(new Error(`Timetable worker exited with code ${code}`)));
    });
}

// Worker entry point: when this file is loaded by generateTimetableInWorker, run generation and report back.
if (parentPort) {
    try {
        generateTimetable(workerData);
        parentPort.postMessage({});
    } catch (error) {
        parentPort.postMessage({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) });
    }
}


