import * as fs from 'fs';
import * as path from 'path';
import { DOMParser } from '@xmldom/xmldom';
import { type RealtimeEntity, type StopTimeUpdate, getRouteId, getStopId, getTripId, getTripUpdate } from './gtfsRealtime';
import { LOG_LABELS, log, findRouteValue } from './customUtils';
import { calculateDistance } from './trainPairs';
import type { RailNetwork } from './railNetwork';

// Only the first few untimed stops (in feed order) are kept, so stops without times can't grow the list
const UNTIMED_STOP_LIMIT = 4;

// With mergeOnTripId, tracked trains on the same trip within this distance (metres) are treated as one train
const TRIP_MERGE_MAX_DISTANCE_M = 10_000;

export interface LEDRailsAPI {
    routeToColorId: Record<string, number>; // Map of route names to color IDs
    url: string; // URL of the LED Rails API endpoint e.g. "/akl-ltm/100.json"
    blockRemap: Array<{
        start: number; // Start block number for remapping (inclusive)
        end: number;  // End block number for remapping (inclusive)
        offset: number; // Offset to apply for remapping e.g. 302 with offset -1 becomes 301
    }> | undefined; // Optional remapping of block numbers for this board revision
    randomizeTimeOffset: boolean; // Whether to randomize time offsets for LED updates
    updateInterval: number; // Interval in seconds between updates
    output: LEDRailsAPIOutput; // The prepared output to send to the LED Rails API
}

interface LEDRailsAPIOutput {
    version: string;                    // Intended Hardware Version of the Board (e.g. "100" for V1.0.0)
    timestamp: number;                  // Epoch Seconds timestamp of this update
    update: number;                     // Offset time from timestamp for next update
    colors: Record<number, number[]>;   // Map color Id to [R,G,B] (0-255)
    updates: LEDUpdate[];               // Map block number to LEDUpdate
}

interface LEDUpdate {
    b: number[]; // [Pre, Post] update track block number (e.g., LED D102 is Block number 102)
    c: number; // Color ID
    t: number; // Offset time from timestamp in seconds (When it should change from Pre to Post Block)
}

interface Platform {
    blockNumber: number;              // Track block number (ref from pcb) (e.g., D302 is 302)
    stop_ids: string[] | undefined;   // GTFS stop_ids associated with this platform  (may include prev or next platforms if there are no cross overs)
    excluded_stop_ids: string[] | undefined; // GTFS stop_ids that are explicitly excluded from this platform
    isDefault: boolean | undefined;   // Indicates if this is the default platform for the block (for express trains that don't stop at this station)
    bearing: number | undefined;      // Default bearing The direction of trains on this platform (used if there are multiple default platforms)
    routes: string[] | undefined;     // Allowed gtfs routes for this platform
}

interface TrackBlock {
    blockNumber: number;                // Track block number (ref from pcb) (e.g., D302 is 302)
    platforms: Platform[] | undefined;  // Array of platform objects associated with this block
    altBlock: number | undefined;       // Alternative block number (only use for akl and wlg where one block represents multiple tracks)
    displayThreshold: number | undefined; // Optional display threshold in seconds (used at the end of routes so trains don't time out as the driver changes cabs)
    name: string;                       // Readable Name (e.g. "blockNumber - StationName")
    priority: boolean;                  // Indicates if trains should be put in this block first when blocks overlap (stations should have priority over inter-station blocks)
    polygon: Array<[number, number]>;   // Array of gps bounding box corners [latitude, longitude] tuples
    routes: string[] | undefined;       // Allowed gtfs routes for this block (used to improve junctions and complex stations)
}

export type TrackBlockMap = Map<number, TrackBlock>;

export interface TrainInfo {
    trainId: string; // Vehicle ID from GTFS e.g. "59185" for AMP185
    position: { latitude: number; longitude: number; timestamp: number; speed: number | undefined, bearing: number | undefined }; // GTFS Position update of the train
    currentBlock: number | undefined; // Track block number (e.g., 301)
    currentParentBlock: number | undefined; // Parent block number if current block is an altBlock or platform
    previousBlock: number | undefined; // Previous block number (e.g., 300)
    currentBlockDisplayThreshold: number | undefined; // Display threshold of the current block (can be inherited from platform or parent block)
    route: string; // Route ID from GTFS e.g. "EAST-201"
    tripId: string | undefined; // Trip ID from GTFS
    stops: { stopId: string; departureTime: number }[] | undefined;     // Array of upcoming stop IDs and departure times for this train
}

/**
 * Loads track blocks from a KML file and parses them into a TrackBlockMap.
 *
 * @param railNetwork Rail network configuration and state
 */
export function loadTrackBlocks(railNetwork: RailNetwork): void {
    const cityID = railNetwork.id;
    const defaultDisplayThreshold = railNetwork.config.processingOptions.displayThreshold ?? 300;
    const kmlFilePath = railNetwork.config.trackBlocks?.fileName
        ? path.resolve(railNetwork.configFolderPath, railNetwork.config.trackBlocks.fileName)
        : undefined;
    const jsonFilePath = path.resolve(railNetwork.configFolderPath, "trackBlocks.json");

    if (!kmlFilePath || !fs.existsSync(kmlFilePath)) {
        if (fs.existsSync(jsonFilePath)) {
            loadTrackBlocksFromJson(railNetwork, jsonFilePath, defaultDisplayThreshold);
        }
        else {
            railNetwork.trackBlocks = undefined;
            railNetwork.trackBlockBoundingBox = undefined;
            railNetwork.maxDisplayThreshold = defaultDisplayThreshold;
        }
        return;
    }

    const kmlContent = fs.readFileSync(kmlFilePath, 'utf-8');
    const doc = new DOMParser().parseFromString(kmlContent, 'text/xml');
    const loadedBlocks: TrackBlock[] = [];

    let maxDisplayThreshold: number = defaultDisplayThreshold;
    let trackBlockBoundingBox: { minLat: number; maxLat: number; minLon: number; maxLon: number } | undefined = undefined;


    for (const folder of Array.from(doc.getElementsByTagName('Folder'))) {
        for (const placemark of Array.from(folder.getElementsByTagName('Placemark'))) {
            // const nameElement = placemark.getElementsByTagName('name')[0];
            const id = placemark.getElementsByTagName('name')[0]?.textContent;
            const description = placemark.getElementsByTagName('description')[0]?.textContent;

            // Skip placemarks without a name
            if (!id) {
                log(cityID, 'trackblock.kml Placemark without a name found, skipping.');
                continue;
            }

            const platforms: Platform[] = [];

            if (description) {
                // Split description into lines and then by ',' to extract platforms
                const platformLines = description.split('\n').map(line => line.trim()).filter(line => line.length > 0);
                for (const line of platformLines) {
                    // Expected format: 102,"12260";"12261";,Default,-72deg,[aus:vic:vic-02-LIL:,aus:vic:vic-02-ALM:],

                    // Trim the line to remove any leading/trailing whitespace
                    const trimmedLine = line.trim();
                    if (!trimmedLine) continue; // Skip empty lines

                    // Split by comma if the comma is not between square brackets
                    const parts = trimmedLine.split(/,(?![^[]*\])/);

                    // Initialize variables with defaults
                    let blockNumber: number = 0;
                    const stop_ids: string[] = [];
                    const excluded_stop_ids: string[] = [];
                    let bearing: number | undefined = undefined;
                    let routes: string[] | undefined = [];

                    // Parse block number from first part (should be digits only)
                    if (parts.length > 0 && parts[0]) {
                        const blockMatch = parts[0].match(/^(\d+)$/);
                        if (blockMatch) {
                            blockNumber = parseInt(blockMatch[1]!, 10);
                        }
                    }

                    // Parse stop IDs from second part (index 1). A leading ! excludes the stop from this platform
                    if (parts.length > 1 && parts[1]) {
                        const stopIdsPart = parts[1];
                        // Extract all quoted values like "12260", "12261", or !"12262" for exclusions
                        const stopIdMatches = stopIdsPart.matchAll(/(!?)"([^"]+)"/g);
                        for (const match of stopIdMatches) {
                            const stopId = match[2]?.trim();
                            if (!stopId) continue;
                            if (match[1]) {
                                excluded_stop_ids.push(stopId);
                            } else {
                                stop_ids.push(stopId);
                            }
                        }

                        // If no quoted values found but the part contains values, try splitting by semicolon
                        if (stop_ids.length === 0 && excluded_stop_ids.length === 0 && stopIdsPart.length > 0) {
                            for (const token of stopIdsPart.split(';')) {
                                const trimmed = token.trim();
                                const stopId = trimmed.replace(/^!/, '').replace(/"/g, '').trim();
                                if (!stopId) continue;
                                if (trimmed.startsWith('!')) {
                                    excluded_stop_ids.push(stopId);
                                } else {
                                    stop_ids.push(stopId);
                                }
                            }
                        }
                    }

                    // Parse isDefault by checking if "Default" appears in any part
                    const isDefault = parts.some(part => part === 'Default');

                    // Parse bearing by checking for pattern "XXXdeg" in any part
                    for (const part of parts) {
                        if (part.toLowerCase().includes('deg')) {
                            // Check for invalid capitalization of 'deg' (e.g., 'Deg', 'DEG')
                            const degMatches = part.match(/deg/gi);
                            if (degMatches && degMatches.some(m => m !== 'deg')) {
                                log(cityID, `Warning: Invalid capitalization for 'deg' in trackblock configuration: '${part}' in placemark '${id}'. Expected lowercase 'deg'.`);
                            }

                            const bearingMatch = part.match(/^(-?\d+)deg$/);
                            if (bearingMatch && bearingMatch[1]) {
                                bearing = parseInt(bearingMatch[1], 10);
                                if (bearing < 0) bearing += 360; // Convert negative to positive bearing
                                bearing %= 360; // Normalize to 0-359
                                break; // Found bearing, no need to check other parts
                            }
                        }
                    }

                    // Parse routes by checking for pattern "[...]" in any part
                    for (const part of parts) {
                        if (part.startsWith('[') && part.endsWith(']')) {
                            const routesPart = part.slice(1, -1); // Remove brackets
                            routes = routesPart.split(',')
                                .map(s => s.trim())
                                .filter(s => s.length > 0);
                            break; // Found routes, no need to check other parts
                        }
                    }

                    if (routes.length === 0) {
                        routes = undefined;
                    }

                    platforms.push({
                        blockNumber,
                        stop_ids,
                        excluded_stop_ids,
                        isDefault,
                        bearing,
                        routes,
                    });
                }
            }


            // Extracts the first sequence of digits from the ID to use as the block number.
            let priority = false;
            let displayThreshold: number | undefined;
            let blockNumber: number;
            let altBlock: number | undefined;
            let routes: string[] | undefined;

            const blockNumberMatch = id.match(/(\d+)/);
            if (blockNumberMatch && blockNumberMatch[1]) {
                blockNumber = parseInt(blockNumberMatch[1], 10);
                if (platforms.length > 0 && !platforms.map(p => p.blockNumber).includes(blockNumber)) {
                    log(cityID, `trackblock.kml Placemark '${id}' block number ${blockNumber} not found in any platform definitions`);
                }
            } else {
                log(cityID, `trackblock.kml polygon does not contain a block number: ${id}`);
                continue;
            }

            // Parse altBlock from +N in the id string (e.g., "+402" means altBlock is 402)
            const altBlockMatch = id.match(/\+(\d+)/);
            if (altBlockMatch && altBlockMatch[1]) {
                altBlock = parseInt(altBlockMatch[1], 10);
            }

            // Parse routes from "[ROUTE1,ROUTE2]" at the end of the id string
            const routesMatch = id.match(/\[([^\]]+)\]/);
            if (routesMatch && routesMatch[1]) {
                routes = routesMatch[1].split(',').map(s => s.trim()).filter(Boolean);
            }

            // Parse displayThreshold from {TIME>N}
            const thresholdMatch = id.match(/\{TIME<\s*(\d+)\}/);
            if (thresholdMatch && thresholdMatch[1]) {
                displayThreshold = parseInt(thresholdMatch[1], 10);
            }

            // Parse priority from presence of a group of letters (>=3) anywhere in the ID
            const nameMatch = id.match(/[a-zA-Z]{3,}/);
            if (nameMatch) {
                priority = true;
            }

            const coordinatesElement = placemark.getElementsByTagName('coordinates')[0];
            const coordsString = coordinatesElement?.textContent?.trim();

            if (coordsString) {
                const points = coordsString
                    .split(/\s+/)
                    .map((coordPairStr) => {
                        const [lon, lat] = coordPairStr.split(',').map(Number);
                        return [lat, lon] as [number, number];
                    })
                    .filter(point => !isNaN(point[0]) && !isNaN(point[1]));

                // Update track block bounding box
                for (const point of points) {
                    if (!trackBlockBoundingBox) {
                        trackBlockBoundingBox = { minLat: point[0], maxLat: point[0], minLon: point[1], maxLon: point[1] };
                    } else {
                        trackBlockBoundingBox.minLat = Math.min(trackBlockBoundingBox.minLat, point[0]);
                        trackBlockBoundingBox.maxLat = Math.max(trackBlockBoundingBox.maxLat, point[0]);
                        trackBlockBoundingBox.minLon = Math.min(trackBlockBoundingBox.minLon, point[1]);
                        trackBlockBoundingBox.maxLon = Math.max(trackBlockBoundingBox.maxLon, point[1]);
                    }
                }

                if (points.length > 0) {
                    loadedBlocks.push({
                        name: id,
                        displayThreshold,
                        blockNumber,
                        platforms: platforms.length > 0 ? platforms : undefined,
                        altBlock,
                        priority,
                        polygon: points,
                        routes,
                    });
                    if (displayThreshold !== undefined) {
                        maxDisplayThreshold = maxDisplayThreshold === undefined
                            ? displayThreshold
                            : Math.max(maxDisplayThreshold, displayThreshold);
                    }
                } else {
                    log(cityID, `trackblock.kml Placemark '${id}' had no valid coordinates`);
                }
            } else {
                log(cityID, `trackblock.kml Placemark '${id}' missing coordinates`);
            }
        }
    }

    // Check that bearings are 180 degrees apart for platforms within the same block
    for (const block of loadedBlocks) {
        let bearing = undefined;
        for (const platform of block.platforms ?? []) {
            if (platform.bearing) {
                if (bearing == undefined) {
                    bearing = platform.bearing;
                } else {
                    if (bearing != (platform.bearing + 180) % 360 && bearing != platform.bearing) {
                        log(cityID, `Inconsistent bearings found in block ${block.blockNumber} platforms (${bearing} vs ${platform.bearing})`);
                    }
                }
            }
        }
    }

    // Clear existing map and add sorted blocks
    const trackBlocks: TrackBlockMap = new Map<number, TrackBlock>(); // Map<blockNumber, TrackBlock>
    loadedBlocks
        // Blocks with routes first, then priority, then the rest
        .sort((a, b) => {
            // Routes first
            if (a.routes && !b.routes) return -1;
            if (!a.routes && b.routes) return 1;
            // Priority next
            if (a.priority && !b.priority) return -1;
            if (!a.priority && b.priority) return 1;
            // Otherwise, keep original order
            return 0;
        })
        .forEach(block => {
            trackBlocks.set(block.blockNumber, block);
        });

    if (loadedBlocks.length !== trackBlocks.size) {
        const overwrittenBlocks = loadedBlocks.length - trackBlocks.size;
        const duplicateBlockNumbers = loadedBlocks.map(b => b.blockNumber).filter((num, index, arr) => arr.indexOf(num) !== index);
        log(cityID, `Duplicate block numbers found in ${railNetwork.config.trackBlocks.fileName}, ${overwrittenBlocks} blocks were overwritten. Duplicate block numbers: ${[...new Set(duplicateBlockNumbers)].join(', ')}`);
    }

    // Save to json for debugging
    // saveToCache(railNetwork.id, "trackBlocks", Array.from(trackBlocks.values()));

    railNetwork.trackBlocks = trackBlocks;
    railNetwork.maxDisplayThreshold = maxDisplayThreshold;
    railNetwork.trackBlockBoundingBox = trackBlockBoundingBox;
}

/**
 * Loads track blocks from a JSON file (an array of TrackBlock objects, as written to the cache) into a TrackBlockMap.
 *
 * @param railNetwork Rail network configuration and state
 * @param jsonFilePath Path to the trackBlocks.json file
 * @param defaultDisplayThreshold Display threshold used when no block defines one
 */
function loadTrackBlocksFromJson(railNetwork: RailNetwork, jsonFilePath: string, defaultDisplayThreshold: number): void {
    const blocks = JSON.parse(fs.readFileSync(jsonFilePath, 'utf-8')) as TrackBlock[];
    const trackBlocks: TrackBlockMap = new Map<number, TrackBlock>();
    let maxDisplayThreshold: number = defaultDisplayThreshold;
    let trackBlockBoundingBox: { minLat: number; maxLat: number; minLon: number; maxLon: number } | undefined = undefined;

    for (const block of blocks) {
        trackBlocks.set(block.blockNumber, block);

        if (block.displayThreshold !== undefined) {
            maxDisplayThreshold = Math.max(maxDisplayThreshold, block.displayThreshold);
        }

        for (const [lat, lon] of block.polygon ?? []) {
            if (!trackBlockBoundingBox) {
                trackBlockBoundingBox = { minLat: lat, maxLat: lat, minLon: lon, maxLon: lon };
            } else {
                trackBlockBoundingBox.minLat = Math.min(trackBlockBoundingBox.minLat, lat);
                trackBlockBoundingBox.maxLat = Math.max(trackBlockBoundingBox.maxLat, lat);
                trackBlockBoundingBox.minLon = Math.min(trackBlockBoundingBox.minLon, lon);
                trackBlockBoundingBox.maxLon = Math.max(trackBlockBoundingBox.maxLon, lon);
            }
        }
    }

    railNetwork.trackBlocks = trackBlocks;
    railNetwork.maxDisplayThreshold = maxDisplayThreshold;
    railNetwork.trackBlockBoundingBox = trackBlockBoundingBox;
}

/**
 * Checks if a point is inside a polygon using the Ray Casting algorithm.
 *
 * @param pointLat Latitude of the point to check
 * @param pointLng Longitude of the point to check
 * @param polygon Array of [lat, lng] tuples defining the polygon vertices
 * @returns True if the point is inside the polygon, false otherwise
 */
function isPointInPolygon(pointLat: number, pointLng: number, polygon: Array<[number, number]>): boolean {
    if (!polygon || polygon.length < 3) {
        // A polygon needs at least 3 vertices
        return false;
    }

    let isInside = false;

    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const pi = polygon[i];
        const pj = polygon[j];
        if (!pi || !pj) continue;
        const lat_i = pi[0];
        const lng_i = pi[1];
        const lat_j = pj[0];
        const lng_j = pj[1];

        // Check if the point's latitude is between the latitudes of the edge's endpoints
        const isLatBetweenEdgePoints = (lat_i > pointLat) !== (lat_j > pointLat);
        // Guard against division by zero
        if (lat_j !== lat_i) {
            // Calculate the longitude of the intersection of the ray with the edge
            const intersectionLng = (lng_j - lng_i) * (pointLat - lat_i) / (lat_j - lat_i) + lng_i;
            // If the point's latitude is between edge points and its longitude is to the left of intersection
            if (isLatBetweenEdgePoints && pointLng < intersectionLng) {
                isInside = !isInside;
            }
        }
    }
    return isInside;
}

/**
 * Calculates speed in meters per second between two geographic points over a time interval.
 * @param lat1 Latitude of the first point
 * @param lon1 Longitude of the first point
 * @param lat2 Latitude of the second point
 * @param lon2 Longitude of the second point
 * @param time1 Timestamp of the first point in seconds since epoch
 * @param time2 Timestamp of the second point in seconds since epoch
 * @returns Speed in meters per second
 */
function calculatedSpeed(lat1: number, lon1: number, lat2: number, lon2: number, time1: number, time2: number): number {
    const distanceMeters = calculateDistance(lat1, lon1, lat2, lon2);
    const timeDeltaSeconds = time2 - time1;
    if (timeDeltaSeconds > 0) {
        return distanceMeters / timeDeltaSeconds;
    } else {
        return 0;
    }
}

/**
 * Checks if a route is allowed based on a list of rules.
 * Rules can be inclusions (e.g. "ROUTE1") or exclusions (e.g. "!ROUTE2").
 * If exclusion rules exist, any route matching an exclusion is disallowed.
 * If inclusion rules exist, the route must match at least one inclusion.
 * If no inclusion rules exist (only exclusions or empty), the route is allowed (unless excluded).
 *
 * @param trainRoute The route ID of the train
 * @param rules Array of rule strings
 * @returns True if allowed, false otherwise
 */
function isRouteAllowed(trainRoute: string, rules: string[] | undefined): boolean {
    if (!rules || rules.length === 0) return true;

    const inclusions = rules.filter(r => !r.startsWith('!'));
    const exclusions = rules.filter(r => r.startsWith('!')).map(r => r.substring(1));

    // Check exclusions first
    if (exclusions.some(ex => trainRoute.includes(ex))) {
        return false;
    }

    // Check inclusions if they exist
    if (inclusions.length > 0) {
        if (!inclusions.some(inc => trainRoute.includes(inc))) {
            return false;
        }
    }

    return true;
}

/**
 * Checks if a train is allowed to stop at a platform based on route and excluded stop IDs.
 *
 * @param train Train information
 * @param platform Platform information
 * @returns True if the train is allowed to stop at the platform, false otherwise
 */
export function isTrainAllowedAtPlatform(train: TrainInfo, platform: Platform): boolean {
    if (platform.excluded_stop_ids?.some(excludedStopId => train.stops?.some(stop => stop.stopId === excludedStopId))) {
        return false;
    }
    if (!isRouteAllowed(train.route, platform.routes)) {
        return false;
    }
    return true;
}

/**
 * Checks if a train is within a specific track block polygon.
 *
 * @param trackBlocks Map of track blocks
 * @param train Train information
 * @param blockNumber Track block number to check
 * @returns True if the train is within the block's polygon, false otherwise
 */
export const trainInBlock = (trackBlocks: TrackBlockMap, train: TrainInfo, blockNumber: number): boolean => {
    const block = trackBlocks.get(blockNumber);
    if (block) {
        // If block routes are defined, check if the train's route is allowed in this block
        if (!isRouteAllowed(train.route, block.routes)) {
            return false;
        } else {
            return isPointInPolygon(train.position.latitude, train.position.longitude, block.polygon);
        }
    }
    return false;
};

/**
 * Updates tracked train information based on current GTFS train positions.
 *
 * Synchronizes train data between GTFS feeds and internal tracking,
 * updates train positions, and determines which track block each train occupies.
 *
 * @param trackBlocks Map of track blocks with polygon boundary data
 * @param trackedTrains Current array of tracked train information
 * @param gtfsTrains Array of train entities from GTFS real-time feed
 * @param displayThreshold Time in seconds to display trains after their last update
 * @param invisibleTrainIds List of train IDs that should be hidden
 * @returns Updated array of tracked trains with current positions and block assignments
 */
export function updateTrackedTrains(
    railNetwork: RailNetwork,
    trackedTrains: TrainInfo[],
    gtfsTrains: RealtimeEntity[],
    invisibleTrainIds: string[],
): TrainInfo[] {

    // Synchronize GTFS train data with our tracked trains
    const updatedTrains = syncTrainData(trackedTrains, gtfsTrains, railNetwork.config.processingOptions.mergeOnTripId ?? false, railNetwork.stopAliases);

    if (railNetwork.config.processingOptions.removeMissingTrains) {
        removeMissingTrains(trackedTrains, gtfsTrains, updatedTrains);
    }

    // Update track block assignments for all trains with valid positions
    if (railNetwork.trackBlocks) {
        assignBlocksToTrains(railNetwork, trackedTrains, invisibleTrainIds);
    }

    return trackedTrains;
}

/**
 * Synchronizes train data between GTFS feed and internal tracking.
 *
 * @param trackedTrains Array of tracked train information
 * @param gtfsTrains Array of train entities from GTFS real-time feed
 * @param mergeOnTripId Merge records on the same trip within TRIP_MERGE_MAX_DISTANCE_M when the vehicle ID does not match, and remove existing duplicates
 * @param stopAliases Realtime stop_id to extra stop_id map from stopAliases.json, if configured
 * @returns Tracked trains that were matched to a GTFS entity during this sync
 */
function syncTrainData(trackedTrains: TrainInfo[], gtfsTrains: RealtimeEntity[], mergeOnTripId: boolean, stopAliases: Map<string, string> | undefined): Set<TrainInfo> {
    const updatedTrains = new Set<TrainInfo>();

    gtfsTrains.forEach(gtfsTrain => {
        const vehicleId = gtfsTrain.vehicle?.vehicle?.id;

        // Without a vehicle ID, matching on 'UNKNOWN' would merge unrelated trains, so skip it when trip merging is on
        // let existingTrain = (vehicleId !== undefined || !mergeOnTripId)
        let existingTrain = (vehicleId !== undefined)
            ? trackedTrains.find(t => t.trainId === (vehicleId ?? 'UNKNOWN'))
            : undefined;

        if (!existingTrain && mergeOnTripId) {
            existingTrain = findTrainOnSameTrip(trackedTrains, getGtfsTripId(gtfsTrain), gtfsTrain.vehicle?.position);
            if (existingTrain && vehicleId !== undefined) {
                existingTrain.trainId = vehicleId;
            }
        }

        if (existingTrain) {
            updatedTrains.add(existingTrain);
            updateExistingTrainPosition(existingTrain, gtfsTrain, stopAliases);
        } else {
            addNewTrain(trackedTrains, gtfsTrain, stopAliases);
        }
    });

    if (mergeOnTripId) {
        mergeDuplicateTripRecords(trackedTrains);
    }

    return updatedTrains;
}

/**
 * Removes tracked trains whose vehicle ID is no longer in the GTFS entities. Sydney changes the vehicle ID when a train
 * changes route and drops the old entity, so the old record would otherwise linger until stale cleanup.
 * Trains with no vehicle ID ('UNKNOWN') and trains updated this sync are kept.
 *
 * @param trackedTrains Array of tracked train information, updated in place
 * @param gtfsTrains Array of train entities from GTFS real-time feed
 * @param updatedTrains Tracked trains that were matched to a GTFS entity during this sync
 */
function removeMissingTrains(trackedTrains: TrainInfo[], gtfsTrains: RealtimeEntity[], updatedTrains: Set<TrainInfo>): void {
    const vehicleIds = new Set(gtfsTrains.map(gtfsTrain => gtfsTrain.vehicle?.vehicle?.id));

    for (let index = trackedTrains.length - 1; index >= 0; index--) {
        const train = trackedTrains[index];
        if (!train || train.trainId === 'UNKNOWN' || updatedTrains.has(train) || vehicleIds.has(train.trainId)) continue;
        trackedTrains.splice(index, 1);
    }
}

/**
 * Finds the most recently updated tracked train on the same trip and close to the given position.
 * The vehicle ID changes as a train passes signals, so this is needed to keep one record per train.
 *
 * @param trackedTrains Array of tracked train information
 * @param tripId Trip ID of the GTFS train entity
 * @param position Position of the GTFS train entity
 * @returns The matching tracked train, or undefined if none matches
 */
function findTrainOnSameTrip(trackedTrains: TrainInfo[], tripId: string | undefined, position: { latitude: number; longitude: number } | undefined): TrainInfo | undefined {
    if (!tripId || !position) return undefined;

    return trackedTrains
        .filter(t => t.tripId === tripId && calculateDistance(t.position.latitude, t.position.longitude, position.latitude, position.longitude) <= TRIP_MERGE_MAX_DISTANCE_M)
        .sort((a, b) => b.position.timestamp - a.position.timestamp)[0];
}

/**
 * Removes tracked trains that share a trip ID with a newer record within TRIP_MERGE_MAX_DISTANCE_M, so each train is listed once.
 *
 * @param trackedTrains Array of tracked train information, updated in place
 */
function mergeDuplicateTripRecords(trackedTrains: TrainInfo[]): void {
    const keptByTrip = new Map<string, TrainInfo[]>();

    for (const train of trackedTrains.slice().sort((a, b) => b.position.timestamp - a.position.timestamp)) {
        const tripId = train.tripId;
        if (tripId === undefined) continue;

        const kept = keptByTrip.get(tripId) ?? [];
        const isDuplicate = kept.some(k => calculateDistance(k.position.latitude, k.position.longitude, train.position.latitude, train.position.longitude) <= TRIP_MERGE_MAX_DISTANCE_M);

        if (isDuplicate) {
            trackedTrains.splice(trackedTrains.indexOf(train), 1);
        } else {
            kept.push(train);
            keptByTrip.set(tripId, kept);
        }
    }
}

/**
 * Gets the absolute departure (or arrival) time in epoch seconds for a stop time update.
 *
 * @param stu StopTimeUpdate from GTFS realtime
 * @returns Epoch seconds, or NaN if the update has no realtime time
 */
function getStopTimeUpdateTime(stu: StopTimeUpdate): number {
    if (stu.departure?.time) return Number(stu.departure.time);
    if (stu.arrival?.time) return Number(stu.arrival.time);
    return NaN;
}

/**
 *
 * @param stops Array of upcoming stops, updated in place
 * @param stopAliases Map of realtime stop_id to the stop_id to add alongside it
 */
function applyStopAliases(stops: { stopId: string; departureTime: number }[], stopAliases: Map<string, string>): void {
    for (const stop of stops.slice()) {
        const aliasId = stopAliases.get(stop.stopId);
        if (!aliasId || aliasId === stop.stopId) continue;

        const existingStop = stops.find(s => s.stopId === aliasId);
        if (existingStop) {
            existingStop.departureTime = stop.departureTime;
        } else {
            stops.push({ stopId: aliasId, departureTime: stop.departureTime });
        }
    }
}

/**
 * Parses and adds new stops from a trip update to the existing list of upcoming stops.
 * Filters out stops more than 10 minutes in the past and sorts them by closest to current time.
 *
 * @param stops Current array of upcoming stops
 * @param tripUpdate Array of StopTimeUpdates from GTFS
 * @param stopId Stop ID of the train's current position (from the vehicle), which may not appear in the trip update
 * @param vehicleTimestamp Vehicle position timestamp in epoch seconds, used as the departure time for the current stop
 * @param stopAliases Map of realtime stop_id to the stop_id to add alongside it, if configured
 * @returns Updated array of stops, or undefined if no valid stops remain
 */
function addNewStopsFromTripUpdate(stops: { stopId: string; departureTime: number }[], tripUpdate: StopTimeUpdate[] | undefined, stopId: string | undefined, vehicleTimestamp: number | undefined, stopAliases: Map<string, string> | undefined): { stopId: string; departureTime: number }[] | undefined {
    if (tripUpdate) {
        const untimedStopIds = new Set<string>();

        for (const stu of tripUpdate) {
            const stopId = getStopId(stu) ?? '';
            const newDepartureTime = getStopTimeUpdateTime(stu);

            if (!Number.isFinite(newDepartureTime)) {
                if (untimedStopIds.size >= UNTIMED_STOP_LIMIT && !untimedStopIds.has(stopId)) continue;
                untimedStopIds.add(stopId);
            }

            const existingStop = stops.find(s => s.stopId === stopId);

            if (existingStop) {
                if (existingStop.departureTime !== newDepartureTime) {
                    existingStop.departureTime = newDepartureTime;
                }
            } else {
                stops.push({ stopId, departureTime: newDepartureTime });
            }
        }

        // Drop untimed stops that are no longer in the current trip update's first few stops
        stops = stops.filter(s => Number.isFinite(s.departureTime) || untimedStopIds.has(s.stopId));
    }

    // Sydney feeds put the current signal in the vehicle stopId, which is not in the trip update.
    // Add it (or update it) with the vehicle timestamp so it takes precedence over any trip update time.
    if (stopId && vehicleTimestamp) {
        const vehicleStop = stops.find(s => s.stopId === stopId);
        if (vehicleStop) {
            vehicleStop.departureTime = vehicleTimestamp;
        } else {
            stops.push({ stopId, departureTime: vehicleTimestamp });
        }
    }

    const now = Math.ceil(Date.now() / 1000);
    // Filter out stops that are more than 10 minutes in the past
    stops = stops.filter(s => !Number.isFinite(s.departureTime) || s.departureTime === 0 || (s.departureTime >= now - 60 * 10));

    if (stopAliases) applyStopAliases(stops, stopAliases);

    // Sort stops by absolute seconds from now (closest to current time first)
    // Only sort when every stop has a time; otherwise keep trip-update order
    if (stops.every(s => Number.isFinite(s.departureTime))) {
        stops.sort((a, b) => Math.abs(a.departureTime - now) - Math.abs(b.departureTime - now));
    }

    return stops.length > 0 ? stops : undefined;
}

/**
 * Updates position data for an existing tracked train.
 *
 * @param trackedTrain Tracked train to update
 * @param gtfsTrain GTFS train entity with new position data
 * @param stopAliases Realtime stop_id to extra stop_id map, if configured
 */
function updateExistingTrainPosition(trackedTrain: TrainInfo, gtfsTrain: RealtimeEntity, stopAliases: Map<string, string> | undefined): void {
    const newPosition = gtfsTrain.vehicle?.position;

    if (((newPosition?.latitude != trackedTrain.position.latitude ||
        newPosition?.longitude != trackedTrain.position.longitude)
        || gtfsTrain.vehicle?.timestamp && trackedTrain.position.timestamp < gtfsTrain.vehicle?.timestamp) ||
        (gtfsTrain.vehicle?.stopId && trackedTrain.stops && trackedTrain.stops[0]?.stopId !== gtfsTrain.vehicle.stopId)) {
        // Position has changed or timestamp is newer or (gtfs vehicle stopID is different from the first stop in the tracked train's stops list... SYD things!)

        let newSpeed = newPosition?.speed;

        if (!newSpeed) { // If GTFS feed doesn't provide speed, calculate it based on distance and time delta
            newSpeed = calculatedSpeed(trackedTrain.position.latitude, trackedTrain.position.longitude, newPosition?.latitude ?? 0, newPosition?.longitude ?? 0, trackedTrain.position.timestamp, gtfsTrain.vehicle?.timestamp ?? 0);
        }


        if (newSpeed > 2) { // 2 m/s = ~7 km/h
            if (newPosition?.bearing) {
                // Only update bearing if speed is reasonable (to avoid erratic bearing changes when stationary)
                trackedTrain.position.bearing = newPosition?.bearing;
            } else if (newPosition?.latitude && newPosition?.longitude) {
                // Calculate bearing from position change
                const deltaLat = newPosition.latitude - trackedTrain.position.latitude;
                const deltaLon = newPosition.longitude - trackedTrain.position.longitude;
                const calculatedBearing = Math.atan2(deltaLon, deltaLat) * (180 / Math.PI);
                trackedTrain.position.bearing = (calculatedBearing + 360) % 360; // Normalize to 0-359
            }
        }

        if (newSpeed <= 1) { // 1 m/s = ~3.6 km/h (treat as stationary and apply smoothing to position updates to reduce GPS jitter when stopped)
            const SMOOTHING_FACTOR = 0.95;
            trackedTrain.position.latitude = (
                trackedTrain.position.latitude * SMOOTHING_FACTOR +
                (newPosition?.latitude ?? 0) * (1 - SMOOTHING_FACTOR)
            );
            trackedTrain.position.longitude = (
                trackedTrain.position.longitude * SMOOTHING_FACTOR +
                (newPosition?.longitude ?? 0) * (1 - SMOOTHING_FACTOR)
            );
        } else {
            trackedTrain.position.latitude = newPosition?.latitude ?? 0;
            trackedTrain.position.longitude = newPosition?.longitude ?? 0;
        }


        // Update other position properties
        trackedTrain.position.speed = newSpeed;
        trackedTrain.position.timestamp = gtfsTrain.vehicle?.timestamp ?? 0;

        trackedTrain.route = String(getRouteId(gtfsTrain.vehicle?.trip) ?? 'OUT-OF-SERVICE');
        trackedTrain.tripId = getGtfsTripId(gtfsTrain);
        trackedTrain.stops = addNewStopsFromTripUpdate(trackedTrain.stops ?? [], getTripUpdate(gtfsTrain)?.stopTimeUpdate, getStopId(gtfsTrain.vehicle), Number(gtfsTrain.vehicle?.timestamp) || undefined, stopAliases);
    }
}

/**
 * Adds a new train to the tracked trains array.
 *
 * @param trackedTrains Array of tracked train information
 * @param gtfsTrain GTFS train entity to add
 * @param stopAliases Realtime stop_id to extra stop_id map, if configured
 */
function addNewTrain(trackedTrains: TrainInfo[], gtfsTrain: RealtimeEntity, stopAliases: Map<string, string> | undefined): void {
    const vehicle = gtfsTrain.vehicle;
    const position = vehicle?.position;

    trackedTrains.push({
        trainId: vehicle?.vehicle?.id ?? 'UNKNOWN',
        position: {
            latitude: position?.latitude ?? 0,
            longitude: position?.longitude ?? 0,
            timestamp: vehicle?.timestamp ?? 0,
            speed: position?.speed, // Can be undefined (e.g. WLG does not provide speed)
            bearing: position?.bearing, // Can be undefined
        },
        route: String(getRouteId(vehicle?.trip) ?? 'OUT-OF-SERVICE'),
        currentBlock: undefined,
        previousBlock: undefined,
        currentParentBlock: undefined,
        currentBlockDisplayThreshold: undefined,
        tripId: getGtfsTripId(gtfsTrain),
        stops: addNewStopsFromTripUpdate([], getTripUpdate(gtfsTrain)?.stopTimeUpdate, getStopId(vehicle), Number(vehicle?.timestamp) || undefined, stopAliases),
    });
}

/**
 * Gets the trip ID from a GTFS realtime entity, as it appears in the static GTFS feed.
 * Sydney feeds use camelCase `tripId` on the vehicle's trip, so both casings are checked.
 *
 * @param gtfsTrain GTFS train entity
 * @returns Trip ID, or undefined if the entity has none
 */
function getGtfsTripId(gtfsTrain: RealtimeEntity): string | undefined {
    return getTripId(getTripUpdate(gtfsTrain)?.trip) ?? getTripId(gtfsTrain.vehicle?.trip);
}

/**
 * Assigns track blocks to all trains based on their current positions.
 *
 * @param trackBlocks Map of track blocks
 * @param trackedTrains Array of tracked train information
 * @param displayThreshold Time in seconds to display trains after their last update
 * @param invisibleTrainIds List of train IDs that should be hidden
 */
function assignBlocksToTrains(railNetwork: RailNetwork, trackedTrains: TrainInfo[], invisibleTrainIds: string[]): void {
    const trackBlocks = railNetwork.trackBlocks;
    if (!trackBlocks) return;

    const displayThreshold = railNetwork.config.processingOptions.displayThreshold;
    const maxDisplayThreshold = railNetwork.maxDisplayThreshold ?? displayThreshold;
    const now = Math.ceil(Date.now() / 1000);

    trackedTrains.forEach(train => {
        // Skip really old positions
        if (train.position.timestamp < now - maxDisplayThreshold) {
            train.currentBlock = undefined;
            train.previousBlock = undefined;
            train.currentParentBlock = undefined;
            return;
        }

        // 0. Sanity check coordinates (if invalid, instant stale)
        if (
            railNetwork.trackBlockBoundingBox &&
            (train.position.latitude < railNetwork.trackBlockBoundingBox.minLat ||
                train.position.latitude > railNetwork.trackBlockBoundingBox.maxLat ||
                train.position.longitude < railNetwork.trackBlockBoundingBox.minLon ||
                train.position.longitude > railNetwork.trackBlockBoundingBox.maxLon)
        ) {
            train.currentBlock = undefined;
            train.previousBlock = undefined;
            train.currentParentBlock = undefined;
            return;
        }

        // 1. Check Staleness using Block Threshold
        if (now - train.position.timestamp > (train.currentBlockDisplayThreshold ?? displayThreshold)) {
            if (train.currentBlock == 0 || train.currentBlock == undefined) {
                train.currentBlock = undefined;
                train.previousBlock = undefined;
                train.currentParentBlock = undefined;
                train.currentBlockDisplayThreshold = undefined;
            } else {
                setTrainBlock(train, train.currentParentBlock, 0, train.currentBlockDisplayThreshold); // Move to block 0 which is the "stale" block
            }
            return;
        }

        // 2. Resolve Block Assignment
        // Check if train is still in its current block
        const currentTrackBlock = trackBlocks.get(train.currentParentBlock!);
        if (currentTrackBlock && processBlock(currentTrackBlock, trackBlocks, train)) {
            // Train didn't move blocks.
            // Update previousBlock to match current
            train.previousBlock = train.currentBlock;
        } else {
            // Not in current block (or never had one). Search for block.
            findAndSetTrainBlock(trackBlocks, train);
        }

        // if (train.position.timestamp > now - displayThreshold && train.position.timestamp < now - train.currentBlockDisplayThreshold!) {
        //     console.log(`Thershold = ${train.currentBlockDisplayThreshold} for train ${train.trainId} in block ${train.currentBlock}`);
        // }
    });

    updateAltBlocks(trackBlocks, trackedTrains, invisibleTrainIds);
}

/**
 * Sets the train's current and previous block associations.
 * Updates previousBlock to match what currentBlock was prior to the assignment.
 * 
 * @param train Train information to update
 * @param parentBlockNumber The parent block number (or undefined)
 * @param blockNumber The specific block to set as current
 * @param displayThreshold Optional threshold overriding default staleness
 */
export function getPlatformBlockNumbers(trackBlocks: TrackBlockMap): Set<number> {
    return new Set([...trackBlocks.values()].flatMap(block => block.platforms ?? []).map(platform => platform.blockNumber));
}

function setTrainBlock(train: TrainInfo, parentBlockNumber: number | undefined, blockNumber: number, displayThreshold: number | undefined): void {
    if (train.previousBlock === undefined) {
        // console.log(`Setting previousBlock for train ${train.trainId} to 0 (prevBlock was ${train.previousBlock} and currentBlock to ${blockNumber})`);
        train.previousBlock = 0; // Set previousBlock if not already set
    } else {
        train.previousBlock = train.currentBlock;
        // console.log(`Setting previousBlock for train ${train.trainId} to ${train.previousBlock} (currentBlock to ${blockNumber})`);
    }
    train.currentBlock = blockNumber;
    train.currentBlockDisplayThreshold = displayThreshold;
    train.currentParentBlock = parentBlockNumber;
}

/**
 * Checks whether a platform serves a GTFS stop. Stops listed in excluded_stop_ids never count, even if they are also in stop_ids.
 *
 * @param platform Platform to check
 * @param stopId GTFS stop_id to look for
 * @returns True if the stop is in the platform's stop_ids and not in its excluded_stop_ids
 */
export function platformServesStop(platform: Platform, stopId: string): boolean {
    return platform.stop_ids?.includes(stopId) === true && platform.excluded_stop_ids?.includes(stopId) !== true;
}

/**
 * Evaluates a single track block against a train's position and planned route/stops.
 * If there is a match (including platform logic, if applicable), it updates the train's block values.
 * 
 * @param block The block to test
 * @param trackBlocks Map of all available track blocks
 * @param train The train data being evaluated
 * @returns True if a match was found and block assigned, false otherwise
 */
function processBlock(block: TrackBlock, trackBlocks: TrackBlockMap, train: TrainInfo): boolean {
    if (!trainInBlock(trackBlocks, train, block.blockNumber)) return false;

    if (block.platforms) {
        // 1: Train stops matched against platform stop_ids (stop order takes priority)
        if (train.stops && train.stops.length > 0) {
            for (const stop of train.stops) {
                for (const platform of block.platforms) {
                    if (stop.stopId && platform.stop_ids?.includes(stop.stopId)) {
                        if (isTrainAllowedAtPlatform(train, platform)) {
                            setTrainBlock(train, block.blockNumber, platform.blockNumber, block.displayThreshold);
                            return true;
                        }
                    }
                }
            }
        }

        // 2: Default platforms with matching bearing
        for (const platform of block.platforms) {
            if (platform.isDefault) {
                if (platform.bearing) {
                    if (train.position.bearing) {
                        // If the platform has a bearing, check if the train's heading is within +/-90 degrees
                        train.position.bearing = train.position.bearing % 360;
                        const bearingDiff = Math.abs(platform.bearing - train.position.bearing);
                        const normalizedBearingDiff = bearingDiff > 180 ? 360 - bearingDiff : bearingDiff;
                        if (normalizedBearingDiff <= 90) {
                            if (isTrainAllowedAtPlatform(train, platform)) {
                                setTrainBlock(train, block.blockNumber, platform.blockNumber, block.displayThreshold);
                                return true;
                            }
                        }
                    }
                }
            }
        }

        // 3: Any default platform for this block
        for (const platform of block.platforms) {
            if (platform.isDefault && !platform.bearing && isTrainAllowedAtPlatform(train, platform)) {
                setTrainBlock(train, block.blockNumber, platform.blockNumber, block.displayThreshold);
                return true;
            }
        }
    } else {
        setTrainBlock(train, block.blockNumber, block.blockNumber, block.displayThreshold);
        return true;
    }

    return false;
}

/**
 * Finds and sets the track block for a single train based on its position.
 *
 * @param trackBlocks Map of track blocks
 * @param train Train information
 */
export function findAndSetTrainBlock(trackBlocks: TrackBlockMap, train: TrainInfo): void {
    const referenceBlock = train.currentParentBlock ?? train.currentBlock;

    // Check nearby blocks first
    if (referenceBlock !== undefined) {
        for (let i = referenceBlock - 10; i <= referenceBlock + 10; i++) {
            const block = trackBlocks.get(i);
            if (block && processBlock(block, trackBlocks, train)) return;
        }
    }

    // Check remaining blocks
    for (const block of trackBlocks.values()) {
        if (referenceBlock !== undefined && Math.abs(block.blockNumber - referenceBlock) <= 10) {
            continue;
        }
        if (processBlock(block, trackBlocks, train)) return;
    }

    // Train is not in any known block
    train.currentBlock = undefined;
    train.previousBlock = undefined;
    train.currentBlockDisplayThreshold = undefined;
}

/**
 * Updates alternative block assignments for trains when multiple trains occupy the same block.
 *
 * @param trackBlocks Map of track blocks
 * @param trackedTrains Array of tracked train information
 * @param invisibleTrainIds List of train IDs that should be hidden
 */
function updateAltBlocks(trackBlocks: TrackBlockMap, trackedTrains: TrainInfo[], invisibleTrainIds: string[]) {

    // Sort out multiple trains in the same block by sorting and moving to the altBlockNumber if available
    for (const block of trackBlocks.values()) {
        const trainsInBlock = trackedTrains
            .filter(train => train.currentBlock === block.blockNumber)
            .filter(train => !invisibleTrainIds.includes(train.trainId))
        // .filter(train => train.position.timestamp > Math.ceil(Date.now() / 1000) - 300); // Only consider trains with recent updates
        if (trainsInBlock.length > 1) {
            // Sort trains by route and make sure "OUT-OF-SERVICE" is last
            trainsInBlock.sort((a, b) => {
                if (a.route === 'OUT-OF-SERVICE' && b.route !== 'OUT-OF-SERVICE') return 1;
                if (a.route !== 'OUT-OF-SERVICE' && b.route === 'OUT-OF-SERVICE') return -1;
                return a.route.localeCompare(b.route);
            });

            for (let i = 0; i < trainsInBlock.length; i++) {
                const train = trainsInBlock[i];
                if (!train) continue;
                if (i === 0) {
                    // train.currentBlock = block.blockNumber; // First train stays in the main block
                    setTrainBlock(train, train.currentParentBlock, block.blockNumber, block.displayThreshold);
                } else if (block.altBlock && (i === 1 || i === 2)) {
                    // train.currentBlock = block.altBlock;    // Second train moves to alt block if available
                    setTrainBlock(train, train.currentParentBlock, block.altBlock, block.displayThreshold);
                    if (train.previousBlock === block.blockNumber) {
                        train.previousBlock = block.altBlock;
                    }
                } else {
                    if (train.trainId) {
                        invisibleTrainIds.push(train.trainId);  // Remaining trains are marked as invisible
                    }
                }
            }
        }
    }
}

/**
 * Resolves a route name to a color ID, supporting exact matches and wildcard patterns (e.g., "NTH_*").
 * 
 * @param route The route ID of the train
 * @param routeToColorId Map of route names/patterns to color IDs
 * @returns The matched color ID, or undefined if no match is found
 */
function getColorIdForRoute(route: string, routeToColorId: Record<string, number>): number | undefined {
    return findRouteValue(route, routeToColorId);
}

/**
 * Generates an api output based on the current train block assignments.
 *
 * This function mutates the input LEDRailsAPI object.
 *
 * @param api LEDRailsAPI configuration and output object
 * @param trackedTrains Array of tracked train information
 * @param invisibleTrainIds List of train IDs that should be hidden
 * @returns The mutated LEDRailsAPI object with updated LED statuses
 */
export function generateLedMap(api: LEDRailsAPI, trackedTrains: TrainInfo[], invisibleTrainIds: string[], worstUpdateTimeMS?: number): LEDRailsAPI {
    // Reset updates for this output
    api.output.updates = [];

    // Calculate time thresholds for display and update
    const now = Math.ceil(Date.now() / 1000);
    const updateTime = now - api.updateInterval;

    // Iterate over trains that should be displayed
    trackedTrains
        .filter(train => !invisibleTrainIds.includes(train.trainId)) // Exclude invisible trains (e.g. paired trains)
        .forEach(train => {
            // Only update if both current and previous block are known
            if (train.currentBlock !== undefined && train.previousBlock !== undefined) {
                const colorId = getColorIdForRoute(train.route, api.routeToColorId); // Get color for this route
                if (colorId != undefined) {
                    let timeOffset: number;
                    // Determine time offset for LED animation
                    if (api.randomizeTimeOffset) {
                        if (train.previousBlock === train.currentBlock) {
                            timeOffset = 0; // No movement, no offset
                        } else {
                            timeOffset = Math.floor(Math.random() * (api.updateInterval - 2)) + 2; // Random offset
                        }
                    } else {
                        timeOffset = Math.max(train.position.timestamp - updateTime, 0); // Use timestamp difference
                    }

                    // Add update for this train to the output
                    api.output.updates.push({
                        b: [train.previousBlock, train.currentBlock], // Block transition
                        c: colorId, // Color ID
                        t: timeOffset, // Time offset for animation
                    });
                } else {
                    log(LOG_LABELS.ERROR, `No color mapping for route ${train.route}`);
                }
            }
        });

    // Remap block numbers if required by board revision
    if (api.blockRemap != undefined) {
        api.output.updates = api.output.updates.map(update => {
            const newB = update.b.map(blockNum => {
                for (const rule of api.blockRemap!) {
                    if (blockNum >= rule.start && blockNum <= rule.end) {
                        return blockNum + rule.offset; // Apply remap offset
                    }
                }
                return blockNum;
            });
            return { ...update, b: newB };
        });
    }

    // Set the output timestamp (factor in worst update time)
    api.output.timestamp = now;
    api.output.update = api.updateInterval + (Math.ceil((worstUpdateTimeMS ?? 0) / 1000)) - 1;
    return api;
}
