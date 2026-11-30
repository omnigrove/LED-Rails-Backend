import fs from 'fs';
import path from 'path';
import { parseCSVLine, parseGTFSFileSync, parseStopTimesForTripsSync } from './staticGTFS';
import { Shapes } from 'gtfs-types';
import { TrackBlockMap, TrainInfo, findAndSetTrainBlock, getPlatformBlockNumbers, trainInBlock } from './trackBlocks';
import { calculateDistance } from './trainPairs';

// Simple typed interfaces for the GTFS data we are processing
export interface GTFSCalendarRecord {
    service_id: string;
    monday: string;
    tuesday: string;
    wednesday: string;
    thursday: string;
    friday: string;
    saturday: string;
    sunday: string;
    start_date: string;
    end_date: string;
}

export interface GTFSCalendarDateRecord {
    service_id: string;
    date: string;
    exception_type: string;
}

export interface GTFSTripRecord {
    route_id: string;
    service_id: string;
    trip_id: string;
    shape_id: string;
    trip_headsign: string;
    direction_id: string;
    block_id: string;
    wheelchair_accessible: string;
    bikes_allowed: string;
    stop_times?: GTFSStopTimeRecord[]; // Optional property to hold stop times for this trip
}

export interface GTFSRouteRecord {
    route_id: string;
    route_short_name: string;
    route_long_name: string;
}

export interface GTFSStopTimeRecord {
    trip_id: string;
    arrival_time: string;
    departure_time: string;
    stop_id: string;
    stop_sequence: string;
    stop_headsign: string;
    pickup_type: string;
    drop_off_type: string;
    shape_dist_traveled: string;
}

export interface GTFSShapeRecord {
    shape_id: string;
    points: Shapes[];
}

export interface GTFSStopRecord {
    stop_id: string;
    stop_code?: string;
    stop_name: string;
    stop_desc?: string;
    stop_lat: string;
    stop_lon: string;
    zone_id?: string;
    stop_url?: string;
    location_type?: string;
    parent_station?: string;
    stop_timezone?: string;
    wheelchair_boarding?: string;
    level_id?: string;
    platform_code?: string;
}

export type DayOfWeek = 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday';

export class staticGTFSQuery {
    private gtfsFolderPath: string;

    constructor(gtfsFolderPath: string) {
        this.gtfsFolderPath = gtfsFolderPath;
    }

    /**
     * Determines the day of the week from a YYYYMMDD date string.
     */
    private getDayOfWeekFromDateStr(dateStr: string): DayOfWeek {
        const year = parseInt(dateStr.substring(0, 4));
        const month = parseInt(dateStr.substring(4, 6)) - 1; // 0-indexed
        const day = parseInt(dateStr.substring(6, 8));

        const date = new Date(year, month, day);
        const days: DayOfWeek[] = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
        return days[date.getDay()] as DayOfWeek;
    }

    /**
     * Gets all service_ids that run on a specific date string (YYYYMMDD format).
     * It checks whether the date falls within start_date/end_date and active on the day of the week.
     */
    public getServicesByDate(targetDateYYYYMMDD: string): Set<string> {
        const calendarFile = path.resolve(this.gtfsFolderPath, 'calendar.txt');
        const calendarDatesFile = path.resolve(this.gtfsFolderPath, 'calendar_dates.txt');
        const activeServices = new Set<string>();
        const targetDayOfWeek = this.getDayOfWeekFromDateStr(targetDateYYYYMMDD);

        const targetDateNum = parseInt(targetDateYYYYMMDD);

        if (fs.existsSync(calendarFile)) {
            // Add services that run on the requested weekday within their calendar range.
            const records = parseGTFSFileSync<GTFSCalendarRecord>(calendarFile);
            for (const record of records) {
                const startNum = parseInt(record.start_date);
                const endNum = parseInt(record.end_date);

                if (targetDateNum >= startNum && targetDateNum <= endNum && record[targetDayOfWeek] === '1') {
                    activeServices.add(record.service_id);
                }
            }
        }

        if (fs.existsSync(calendarDatesFile)) {
            // Apply GTFS date-specific additions and removals after the weekly calendar.
            const exceptionRecords = parseGTFSFileSync<GTFSCalendarDateRecord>(calendarDatesFile);
            for (const record of exceptionRecords) {
                if (record.date !== targetDateYYYYMMDD) continue;

                if (record.exception_type === '1') {
                    activeServices.add(record.service_id);
                } else if (record.exception_type === '2') {
                    activeServices.delete(record.service_id);
                }
            }
        }

        return activeServices;
    }

    /**
     * Finds all trip_ids that run on the requested GTFS date (YYYYMMDD).
     */
    public getTripsByDate(targetDateYYYYMMDD: string): GTFSTripRecord[] {
        // First get the active service IDs for the date
        const activeServices = this.getServicesByDate(targetDateYYYYMMDD);
        const tripsFile = path.resolve(this.gtfsFolderPath, 'trips.txt');
        const activeTrips: GTFSTripRecord[] = [];

        if (!fs.existsSync(tripsFile) || activeServices.size === 0) return activeTrips;

        // Now stream trips.txt and extract any trip matching those active service_ids
        const trips = parseGTFSFileSync<GTFSTripRecord>(tripsFile);
        for (const trip of trips) {
            if (activeServices.has(trip.service_id)) {
                activeTrips.push(trip);
            }
        }

        return activeTrips;
    }

    /**
     * Finds all stop_times for a specific trip_id, sorted by stop_sequence.
     * Uses early-break optimization since GTFS stop_times are practically always grouped by trip_id.
     */
    public getStopTimesForTrip(tripId: string): GTFSStopTimeRecord[] {
        const stopTimesFile = path.resolve(this.gtfsFolderPath, 'stop_times.txt');
        const stopTimes: GTFSStopTimeRecord[] = [];
        let foundTrip = false;

        if (!fs.existsSync(stopTimesFile)) return stopTimes;

        const records = parseGTFSFileSync<GTFSStopTimeRecord>(stopTimesFile);
        for (const record of records) {
            if (record.trip_id === tripId) {
                stopTimes.push(record);
                foundTrip = true;
            } else if (foundTrip) {
                // We've moved past our target trip block; break the stream early to save time!
                break;
            }
        }

        // Sort by stop_sequence to ensure they are in chronological order
        return stopTimes.sort((a, b) => parseInt(a.stop_sequence) - parseInt(b.stop_sequence));
    }

    /**
     * SUPER FAST BATCH FETCH: Gets stop_times for MULTIPLE trips in a single run
     * and populates the stop_times property on the provided trip records.
     */
    public getStopTimesForMultipleTrips(trips: GTFSTripRecord[]): void {
        const stopTimesFile = path.resolve(this.gtfsFolderPath, 'stop_times.txt');

        if (!fs.existsSync(stopTimesFile) || trips.length === 0) return;

        const tripMap = new Map<string, GTFSTripRecord>();
        for (const trip of trips) {
            trip.stop_times = [];
            tripMap.set(trip.trip_id, trip);
        }

        // Delegate the high-performance file reading and mapping to staticGTFS
        parseStopTimesForTripsSync<GTFSStopTimeRecord>(stopTimesFile, tripMap);

        for (const trip of trips) {
            if (trip.stop_times) {
                trip.stop_times.sort((a, b) => parseInt(a.stop_sequence) - parseInt(b.stop_sequence));
            }
        }
    }

    /**
     * Loads and groups all shapes from shapes.txt, sorting the points by sequence.
     */
    public getAllShapes(shapeIds?: ReadonlySet<string>): Map<string, GTFSShapeRecord> {
        const shapesFile = path.resolve(this.gtfsFolderPath, 'shapes.txt');
        const shapesMap = new Map<string, GTFSShapeRecord>();

        if (!fs.existsSync(shapesFile)) {
            return shapesMap; // Some GTFS feeds don't have shapes.txt
        }

        const allText = fs.readFileSync(shapesFile, 'utf8');
        const firstLineEnd = allText.search(/\r?\n/);
        if (firstLineEnd === -1) return shapesMap;
        const headers = parseCSVLine(allText.slice(0, firstLineEnd).replace(/^\uFEFF/, ''));
        const shapeIdIndex = headers.indexOf('shape_id');
        const latitudeIndex = headers.indexOf('shape_pt_lat');
        const longitudeIndex = headers.indexOf('shape_pt_lon');
        const sequenceIndex = headers.indexOf('shape_pt_sequence');
        const distanceIndex = headers.indexOf('shape_dist_traveled');

        let lineStart = firstLineEnd + (allText[firstLineEnd] === '\r' ? 2 : 1);
        while (lineStart < allText.length) {
            const lineEnd = allText.indexOf('\n', lineStart);
            const end = lineEnd === -1 ? allText.length : lineEnd;
            const values = parseCSVLine(allText.slice(lineStart, end).replace(/\r$/, ''));
            lineStart = lineEnd === -1 ? allText.length : lineEnd + 1;

            const shapeId = values[shapeIdIndex]?.replace(/^"|"$/g, '');
            const latitude = values[latitudeIndex];
            const longitude = values[longitudeIndex];
            const sequence = values[sequenceIndex];
            if (!shapeId || !latitude || !longitude || !sequence || (shapeIds && !shapeIds.has(shapeId))) continue;

            const record: Shapes = {
                shape_id: shapeId,
                shape_pt_lat: parseFloat(latitude),
                shape_pt_lon: parseFloat(longitude),
                shape_pt_sequence: parseInt(sequence)
            };

            const distance = values[distanceIndex];
            if (distance) record.shape_dist_traveled = parseFloat(distance);

            let shape = shapesMap.get(record.shape_id);
            if (!shape) {
                shape = {
                    shape_id: record.shape_id,
                    points: []
                };
                shapesMap.set(record.shape_id, shape);
            }
            shape.points.push(record);
        }

        // Sort points by sequence for each shape
        for (const shape of shapesMap.values()) {
            shape.points.sort((a, b) => a.shape_pt_sequence - b.shape_pt_sequence);
        }

        return shapesMap;
    }

    /**
     * Loads all stops from stops.txt into a Map keyed by stop_id.
     */
    public getAllStops(): Map<string, GTFSStopRecord> {
        const stopsFile = path.resolve(this.gtfsFolderPath, 'stops.txt');
        const stopsMap = new Map<string, GTFSStopRecord>();

        if (!fs.existsSync(stopsFile)) {
            console.warn(`stops.txt not found at ${stopsFile}`);
            return stopsMap;
        }

        // console.time('Parsing stops.txt');
        const records = parseGTFSFileSync<GTFSStopRecord>(stopsFile);
        for (const record of records) {
            stopsMap.set(record.stop_id, record);
        }
        // console.timeEnd('Parsing stops.txt');

        return stopsMap;
    }

    /**
     * Loads routes from routes.txt into a Map keyed by route_id.
     */
    public getAllRoutes(): Map<string, GTFSRouteRecord> {
        const routesFile = path.resolve(this.gtfsFolderPath, 'routes.txt');
        const routesMap = new Map<string, GTFSRouteRecord>();

        if (!fs.existsSync(routesFile)) return routesMap;

        for (const route of parseGTFSFileSync<GTFSRouteRecord>(routesFile)) {
            routesMap.set(route.route_id, route);
        }

        return routesMap;
    }
}

export interface EstimatedShapePoint extends Shapes {
    estimated_time: string;
    estimated_time_seconds: number;
}

export interface BlockSequence {
    id: string;
    routeId?: string;
    startTimes: number[]; // Seconds from midnight for the first block, used as a reference points for offsets
    color: number[]; // 3x8bit RGB color from the route 
    blocks: { blockNumber: number; offsetSeconds: number; }[];
    routeShortName?: string;
    routeLongName?: string;
    startStation?: string;
    endStation?: string;
    stopBlocks?: { blockNumber: number; stopId: string; }[];
}

export const BEARING_BUCKET_DEGREES = 10;

// The firmware stores block offsets as int16_t seconds.
export const MAX_BLOCK_OFFSET_SECONDS = 32767;

export class TripSimulator {
    public shapesWithIssues: string[] = [];
    private mappedShapePoints = new Map<string, (Shapes & { calc_dist: number })[]>();
    private shapeStopIndices = new Map<string, number[]>();
    private blockPathCache = new Map<string, { pointIndex: number; blockNumber: number }[]>();
    private platformBlockNumbers: Set<number> | undefined;

    constructor(public readonly blockBearingCounts = new Map<number, number[]>()) {}

    public timeToSeconds(timeStr: string): number {
        const parts = timeStr.split(':').map(Number);
        const hours = parts[0] || 0;
        const minutes = parts[1] || 0;
        const seconds = parts[2] || 0;
        return (hours * 3600) + (minutes * 60) + seconds;
    }

    public secondsToTime(seconds: number): string {
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = Math.floor(seconds % 60);
        const pad = (n: number) => n.toString().padStart(2, '0');
        return `${pad(h)}:${pad(m)}:${pad(s)}`;
    }

    public derivePointTimings(
        trip: GTFSTripRecord,
        shape: GTFSShapeRecord,
        stopsMap: Map<string, GTFSStopRecord>,
        dwellTimeSeconds: number = 30
    ): EstimatedShapePoint[] {

        if (!trip.stop_times || trip.stop_times.length === 0) {
            return [];
        }

        // 1. Calculate progressive distance once for each unique shape.
        let mappedPoints = this.mappedShapePoints.get(shape.shape_id);
        if (!mappedPoints) {
            let currentShapeDist = 0;
            mappedPoints = shape.points.map((pt, idx) => {
                if (idx > 0) {
                    const prev = shape.points[idx - 1]!;
                    currentShapeDist += calculateDistance(prev.shape_pt_lat, prev.shape_pt_lon, pt.shape_pt_lat, pt.shape_pt_lon);
                }
                return {
                    ...pt,
                    calc_dist: currentShapeDist
                };
            });
            this.mappedShapePoints.set(shape.shape_id, mappedPoints);
        }

        // 2. Find closest point in shape for each stop
        const stopPattern = trip.stop_times.map(stopTime => stopTime.stop_id).join('|');
        const stopIndexCacheKey = `${shape.shape_id}:${stopPattern}`;
        let stopPointIndices = this.shapeStopIndices.get(stopIndexCacheKey);
        if (!stopPointIndices) {
            let prevPointIndex = 0;
            stopPointIndices = trip.stop_times.map(st => {
                const stopRecord = stopsMap.get(st.stop_id);
                let closestDistToPoint = Infinity;
                let closestIndex = prevPointIndex;
                const targetShapeDistance = Number.parseFloat(st.shape_dist_traveled);

                if (Number.isFinite(targetShapeDistance)) {
                    for (let idx = prevPointIndex; idx < mappedPoints.length; idx++) {
                        const point = mappedPoints[idx]!;
                        if (point.shape_dist_traveled === undefined) continue;

                        const distanceDifference = Math.abs(point.shape_dist_traveled - targetShapeDistance);
                        if (distanceDifference < closestDistToPoint) {
                            closestDistToPoint = distanceDifference;
                            closestIndex = idx;
                        }
                    }
                }

                if (closestIndex === prevPointIndex && closestDistToPoint === Infinity && stopRecord) {
                    const sLat = parseFloat(stopRecord.stop_lat);
                    const sLon = parseFloat(stopRecord.stop_lon);

                    for (let idx = prevPointIndex; idx < mappedPoints.length; idx++) {
                        const pt = mappedPoints[idx]!;
                        const d = calculateDistance(sLat, sLon, pt.shape_pt_lat, pt.shape_pt_lon);
                        if (d < closestDistToPoint) {
                            closestDistToPoint = d;
                            closestIndex = idx;
                        }
                    }
                }

                prevPointIndex = closestIndex;
                return closestIndex;
            });
            this.shapeStopIndices.set(stopIndexCacheKey, stopPointIndices);
        }

        const stops = trip.stop_times.map((st, stopIndex) => {
            const arr = this.timeToSeconds(st.arrival_time);
            let dep = this.timeToSeconds(st.departure_time);
            const hasZeroDwell = arr === dep;

            // If arrival and departure match, treat the GTFS time as the midpoint of the dwell.
            if (hasZeroDwell) {
                const halfDwellTime = dwellTimeSeconds / 2;
                dep += halfDwellTime;
            }

            return {
                ...st,
                arrSecs: hasZeroDwell ? arr - (dwellTimeSeconds / 2) : arr,
                depSecs: dep,
                pointIndex: stopPointIndices![stopIndex]!,
                dist: mappedPoints[stopPointIndices![stopIndex]!]!.calc_dist
            };
        });

        const estimatedPoints: EstimatedShapePoint[] = [];
        const firstStop = stops[0]!;
        const lastStop = stops[stops.length - 1]!;

        // Do not map shape geometry beyond the final scheduled stop. Some shapes continue
        // around a loop after a trip terminates, but that geometry is not part of the trip.
        for (let i = 0; i <= lastStop.pointIndex; i++) {
            const point = mappedPoints[i]!;
            const pDist = point.calc_dist || 0;

            let estSecs = 0;

            if (i <= firstStop.pointIndex) {
                estSecs = firstStop.arrSecs;
            } else if (i >= lastStop.pointIndex) {
                // Determine whether this is the last point in the shape
                estSecs = lastStop.depSecs;
            } else {
                for (let j = 0; j < stops.length - 1; j++) {
                    const prevStop = stops[j]!;
                    const nextStop = stops[j + 1]!;

                    // Compare distance or index to determine bounding range
                    if (i >= prevStop.pointIndex && i <= nextStop.pointIndex) {
                        const distRange = nextStop.dist - prevStop.dist;
                        if (distRange === 0) {
                            estSecs = prevStop.depSecs;
                        } else {
                            const distFraction = (pDist - prevStop.dist) / distRange;
                            // Interpolate exactly between previous departure and next arrival
                            const timeRange = nextStop.arrSecs - prevStop.depSecs;
                            estSecs = prevStop.depSecs + (timeRange * distFraction);
                        }
                        break;
                    }
                }
            }

            // Output both arrival and departure points at the final scheduled stop.
            if (i === lastStop.pointIndex) {
                estimatedPoints.push({
                    ...point,
                    estimated_time_seconds: Math.round(lastStop.arrSecs),
                    estimated_time: this.secondsToTime(Math.round(lastStop.arrSecs))
                });
            }

            estimatedPoints.push({
                ...point,
                estimated_time_seconds: Math.round(estSecs),
                estimated_time: this.secondsToTime(Math.round(estSecs))
            });
        }

        return estimatedPoints;
    }

    private pointBearing(points: EstimatedShapePoint[], index: number): number | undefined {
        const point = points[index];
        const nextPoint = points[index + 1];
        if (!point || !nextPoint) return undefined;
        // Approximate bearing (no latitude scaling)
        const dy = nextPoint.shape_pt_lon - point.shape_pt_lon;
        const dx = nextPoint.shape_pt_lat - point.shape_pt_lat;
        const bearing = (Math.atan2(dy, dx) * 180) / Math.PI;
        return bearing < 0 ? bearing + 360 : bearing;
    }

    // Adds one count per shape point to the direction bucket for each platform block the trip passes through
    private countBlockBearings(trackBlocks: TrackBlockMap, points: EstimatedShapePoint[], blockPath: { pointIndex: number; blockNumber: number }[]): void {
        this.platformBlockNumbers ??= getPlatformBlockNumbers(trackBlocks);
        for (let entry = 0; entry < blockPath.length; entry++) {
            const { pointIndex, blockNumber } = blockPath[entry]!;
            if (!this.platformBlockNumbers.has(blockNumber)) continue;
            const endIndex = blockPath[entry + 1]?.pointIndex ?? points.length;
            for (let i = pointIndex; i < endIndex; i++) {
                const bearing = this.pointBearing(points, i);
                if (bearing === undefined) continue;
                let counts = this.blockBearingCounts.get(blockNumber);
                if (!counts) {
                    counts = new Array<number>(360 / BEARING_BUCKET_DEGREES).fill(0);
                    this.blockBearingCounts.set(blockNumber, counts);
                }
                counts[Math.floor(bearing / BEARING_BUCKET_DEGREES) % counts.length]! += 1;
            }
        }
    }

    // Mirrors the live stop pruning in trackBlocks so a stop the train has already passed (e.g. the first visit to a city loop platform) cannot match on the return leg.
    private getUpcomingStops(stops: { stopId: string; departureTime: number }[], nowSeconds: number): { stopId: string; departureTime: number }[] {
        const DISPLAY_THRESHOLD = 60 * 10; // Past and future threshold for displaying stops
        const upcomingStops = stops
            .filter(s => s.departureTime >= nowSeconds - DISPLAY_THRESHOLD && s.departureTime <= nowSeconds + DISPLAY_THRESHOLD)
            .sort((a, b) => Math.abs(a.departureTime - nowSeconds) - Math.abs(b.departureTime - nowSeconds));

        if (upcomingStops.length >= 4) return upcomingStops;

        // If there are fewer than 2 upcoming stops, include the closest stops to ensure at least 2 are returned
        return stops
            .slice()
            .sort((a, b) => Math.abs(a.departureTime - nowSeconds) - Math.abs(b.departureTime - nowSeconds))
            .slice(0, 4);
    }

    public mapPointsToBlocks(
        trip: GTFSTripRecord,
        points: EstimatedShapePoint[],
        trackBlocks: TrackBlockMap,
        color: number[]
    ): BlockSequence {
        const END_EXTRA_DWELL_SECONDS = 240; // Additional time to add at the end of the route
        const START_EXTRA_DWELL_SECONDS = 240; // Time to add at the start of the route to ensure it appears on the display before moving

        const blocks: { blockNumber: number; offsetSeconds: number; }[] = [];
        const blockPath: { pointIndex: number; blockNumber: number }[] = [];
        const blockPathKey = `${trip.route_id}:${points[0]?.shape_id ?? trip.trip_id}:${trip.stop_times?.map(stop => stop.stop_id).join('|') ?? ''}`;
        let lastBlockNumber: number | undefined = undefined;
        let startTime = 0;

        const cachedBlockPath = this.blockPathCache.get(blockPathKey);
        if (cachedBlockPath) {
            startTime = points[0]?.estimated_time_seconds ?? 0;
            for (const pathPoint of cachedBlockPath) {
                const point = points[pathPoint.pointIndex];
                if (point) {
                    blocks.push({
                        blockNumber: pathPoint.blockNumber,
                        offsetSeconds: point.estimated_time_seconds - startTime
                    });
                }
            }

            lastBlockNumber = blocks[blocks.length - 1]?.blockNumber;
        }

        const stops = trip.stop_times ? trip.stop_times.map(st => ({
            stopId: st.stop_id,
            departureTime: this.timeToSeconds(st.departure_time)
        })) : [];

        const train: TrainInfo = {
            trainId: 'estimate',
            route: trip.route_id,
            position: {
                latitude: 0,
                longitude: 0,
                timestamp: 0,
                bearing: 0,
                speed: undefined
            },
            currentBlock: undefined,
            currentParentBlock: undefined,
            previousBlock: undefined,
            currentBlockDisplayThreshold: undefined,
            stops: [],
            tripId: trip.trip_id
        };

        if (!cachedBlockPath) for (let i = 0; i < points.length; i++) {
            const point = points[i]!;

            if (i === 0) {
                startTime = point.estimated_time_seconds;
            }

            const bearing = this.pointBearing(points, i);

            train.position.latitude = point.shape_pt_lat;
            train.position.longitude = point.shape_pt_lon;
            train.position.timestamp = point.estimated_time_seconds;
            train.position.bearing = bearing;

            if (train.currentBlock && trainInBlock(trackBlocks, train, train.currentBlock)) {
                continue; // Skip if still in the same block
            } else {
                train.stops = this.getUpcomingStops(stops, point.estimated_time_seconds);
                findAndSetTrainBlock(trackBlocks, train);
            }

            if (train.currentBlock !== lastBlockNumber) {
                if (train.currentBlock === undefined) {
                    if (lastBlockNumber === 0) {
                        continue; // Skip as we haven't entered a new block yet
                    } else {
                        train.currentBlock = 0; // Use 0 to signify "not in a block"
                    }
                }
                blocks.push({
                    blockNumber: train.currentBlock,
                    offsetSeconds: point.estimated_time_seconds - startTime
                });
                blockPath.push({ pointIndex: i, blockNumber: train.currentBlock });
                lastBlockNumber = train.currentBlock;
            }
        }

        if (!cachedBlockPath) {
            this.blockPathCache.set(blockPathKey, blockPath);
        }

        this.countBlockBearings(trackBlocks, points, cachedBlockPath ?? blockPath);

        // Append a distinct exit block to signify the train completing the route
        if (points.length > 0 && lastBlockNumber !== 0) {
            const routeEndTime = Math.max(...points.map(point => point.estimated_time_seconds));
            blocks.push({
                blockNumber: 0,
                offsetSeconds: routeEndTime - startTime + END_EXTRA_DWELL_SECONDS
            });
        }

        // Move the timetable base earlier and preserve the original absolute time for every later block transition.
        if (blocks.length > 0) {
            startTime -= START_EXTRA_DWELL_SECONDS;
            for (let index = 1; index < blocks.length; index++) {
                blocks[index]!.offsetSeconds += START_EXTRA_DWELL_SECONDS;
            }
        }

        // Trips that start off-network can have their first LED block far after startTime. Re-base to that block so
        // offsets fit in int16_t. Shifting startTime and every offset by the same amount keeps all absolute times unchanged.
        if (blocks.length > 0 && blocks.some(block => block.offsetSeconds > MAX_BLOCK_OFFSET_SECONDS)) {
            const rebaseSeconds = blocks[0]!.offsetSeconds;
            startTime += rebaseSeconds;
            for (const block of blocks) {
                block.offsetSeconds -= rebaseSeconds;
            }
        }

        return {
            id: trip.trip_id,
            color: color,
            startTimes: [startTime],
            blocks: blocks
        };

    }

    // /**
    //  * Removes "appendages" from a shape where the polyline doubles back on itself.
    //  * Detects when a later point is at an earlier point,
    //  * meaning the shape went on a spur and came back. Removes the spur points.
    //  */
    public removeShapeAppendages(points: Shapes[]): Shapes[] {
        const maxShapeDistance = Math.max(...points.map(point => point.shape_dist_traveled ?? 0));
        const shapeDistanceUnit = maxShapeDistance > 1000 ? 1 : 0.001;

        // Remove simple appendages that go from A to B and back to A (using exact matches)
        const result: Shapes[] = [];
        const seenPoints = new Map<string, number>();

        let resultIndex = 0;
        for (let i = 0; i < points.length; i++) {
            const pt = { ...points[i]! }; // Clone the point so we can update it safely
            const key = `${pt.shape_pt_lat},${pt.shape_pt_lon}`;

            if (seenPoints.has(key)) {
                // Found a loop! Revert our index back to where this point was first seen
                resultIndex = seenPoints.get(key)!;

                // Clean up the map for all points we just effectively "deleted"
                for (let j = resultIndex + 1; j < result.length; j++) {
                    const deletedPt = result[j]!;
                    const deletedKey = `${deletedPt.shape_pt_lat},${deletedPt.shape_pt_lon}`;
                    seenPoints.delete(deletedKey);
                }

                // Re-slice the array to drop the appendage
                result.length = resultIndex + 1;

                // Advance resultIndex so the next point is added after the loop
                resultIndex++;
            } else {
                // If we've removed points previously, we need to correct the distance traveled
                // based on the actual physical distance from the previous point in our new simplified shape
                if (resultIndex > 0) {
                    const prev = result[resultIndex - 1]!;

                    // Inherit the base sequence number incremented by our correct positional index
                    pt.shape_pt_sequence = result[0]!.shape_pt_sequence + resultIndex;

                    if (pt.shape_dist_traveled !== undefined && prev.shape_dist_traveled !== undefined) {
                        const distMeters = calculateDistance(prev.shape_pt_lat, prev.shape_pt_lon, pt.shape_pt_lat, pt.shape_pt_lon);

                        pt.shape_dist_traveled = prev.shape_dist_traveled + (distMeters * shapeDistanceUnit);
                    }
                } else if (resultIndex === 0) {
                    // Ensure the first point retains its base distance if possible
                    pt.shape_pt_sequence = points[0]!.shape_pt_sequence;
                }

                // Not a loop. Keep the point and record its position in our result array
                result.push(pt);
                seenPoints.set(key, resultIndex);
                resultIndex++;
            }
        }

        return result;
    }

    public reduceShapes(shapes: Map<string, GTFSShapeRecord>): Map<string, GTFSShapeRecord> {
        const reducedShapes = new Map<string, GTFSShapeRecord>();

        const MIN_DISTANCE_BETWEEN_POINTS = 100;
        const MAX_DISTANCE_BETWEEN_POINTS = 200;

        for (const [shapeId, shape] of shapes.entries()) {
            const reducedPoints: Shapes[] = [];
            let lastPt: Shapes | null = null;
            for (const pt of shape.points) {
                if (!lastPt) {
                    reducedPoints.push(pt);
                    lastPt = pt;
                    continue;
                }

                const dist = calculateDistance(lastPt.shape_pt_lat, lastPt.shape_pt_lon, pt.shape_pt_lat, pt.shape_pt_lon);
                if (dist < MIN_DISTANCE_BETWEEN_POINTS) {
                    continue;
                }

                if (dist > MAX_DISTANCE_BETWEEN_POINTS) {
                    const segmentCount = Math.ceil(dist / MAX_DISTANCE_BETWEEN_POINTS);
                    for (let segment = 1; segment < segmentCount; segment++) {
                        const fraction = segment / segmentCount;
                        const interpolatedPoint: Shapes = {
                            shape_id: pt.shape_id,
                            shape_pt_lat: lastPt.shape_pt_lat + (pt.shape_pt_lat - lastPt.shape_pt_lat) * fraction,
                            shape_pt_lon: lastPt.shape_pt_lon + (pt.shape_pt_lon - lastPt.shape_pt_lon) * fraction,
                            shape_pt_sequence: lastPt.shape_pt_sequence + (pt.shape_pt_sequence - lastPt.shape_pt_sequence) * fraction
                        };

                        if (lastPt.shape_dist_traveled !== undefined && pt.shape_dist_traveled !== undefined) {
                            interpolatedPoint.shape_dist_traveled = lastPt.shape_dist_traveled +
                                (pt.shape_dist_traveled - lastPt.shape_dist_traveled) * fraction;
                        }

                        reducedPoints.push(interpolatedPoint);
                    }
                }

                reducedPoints.push(pt);
                lastPt = pt;
            }

            reducedShapes.set(shapeId, {
                shape_id: shapeId,
                points: reducedPoints
            });
        }
        return reducedShapes;
    }
}


export function generateIssueShapesMap(
    shapesWithIssues: string[],
    allShapes: Map<string, GTFSShapeRecord>,
    fixedShapes: Map<string, GTFSShapeRecord>,
    outputDir: string
): void {
    if (shapesWithIssues.length === 0) return;

    const shapeLayers: string[] = [];
    const overlays: string[] = [];

    for (const [idx, shapeId] of shapesWithIssues.entries()) {
        const shape = allShapes.get(shapeId);
        if (!shape) continue;

        const fixed = fixedShapes.get(shapeId);
        const origVar = `orig_${idx}`;
        const fixedVar = `fixed_${idx}`;
        const hue = Math.round((idx / shapesWithIssues.length) * 300);

        // Original shape layer
        shapeLayers.push(`
        var ${origVar} = L.layerGroup();
        (function() {
            var pts = ${JSON.stringify(shape.points.map(p => ({
            lat: p.shape_pt_lat,
            lon: p.shape_pt_lon,
            seq: p.shape_pt_sequence,
            dist: p.shape_dist_traveled
        })))};
            var latlngs = [];
            for (var i = 0; i < pts.length; i++) {
                var p = pts[i];
                var ll = [p.lat, p.lon];
                latlngs.push(ll);
                var icon = L.divIcon({
                    className: 'point-label',
                    html: '<span style="border-color:hsl(${hue},100%,40%)">' + p.seq + '</span>'
                });
                L.marker(ll, {icon: icon}).bindPopup('Seq: ' + p.seq + '<br>Dist: ' + (p.dist || 0).toFixed(1) + 'm').addTo(${origVar});
                if (i > 0) {
                    var prev = pts[i-1];
                    var frac = i / pts.length;
                    var segHue = Math.round(frac * 240);
                    L.polyline([[prev.lat, prev.lon], ll], {
                        color: 'hsl(' + segHue + ',100%,50%)',
                        weight: 4
                    }).addTo(${origVar});
                }
            }
        })();`);

        overlays.push(`"${shapeId} (original ${shape.points.length}pts)": ${origVar}`);

        // Fixed shape layer
        if (fixed) {
            shapeLayers.push(`
        var ${fixedVar} = L.layerGroup();
        (function() {
            var pts = ${JSON.stringify(fixed.points.map(p => ({
                lat: p.shape_pt_lat,
                lon: p.shape_pt_lon,
                seq: p.shape_pt_sequence,
                dist: p.shape_dist_traveled
            })))};
            var latlngs = [];
            for (var i = 0; i < pts.length; i++) {
                var p = pts[i];
                var ll = [p.lat, p.lon];
                latlngs.push(ll);
                var icon = L.divIcon({
                    className: 'point-label fixed',
                    html: '<span style="border-color:green">' + p.seq + '</span>'
                });
                L.marker(ll, {icon: icon}).bindPopup('Seq: ' + p.seq + '<br>Dist: ' + (p.dist || 0).toFixed(1) + 'm').addTo(${fixedVar});
                if (i > 0) {
                    var prev = pts[i-1];
                    L.polyline([[prev.lat, prev.lon], ll], {
                        color: 'limegreen',
                        weight: 5
                    }).addTo(${fixedVar});
                }
            }
        })();`);

            overlays.push(`"${shapeId} (fixed ${fixed.points.length}pts)": ${fixedVar}`);
        }
    }

    const html = `<!DOCTYPE html>
<html>
<head>
    <title>Shapes with Issues (${shapesWithIssues.length})</title>
    <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
    <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
    <style>
        body { margin: 0; padding: 0; }
        #map { width: 100vw; height: 100vh; }
        .point-label span {
            display: inline-block;
            background: white;
            border: 2px solid #333;
            border-radius: 50%;
            padding: 1px 4px;
            font-size: 9px;
            text-align: center;
            font-weight: bold;
            white-space: nowrap;
        }
        .leaflet-control-layers {
            max-width: 400px !important;
            min-width: 320px !important;
        }
        .leaflet-control-layers-overlays label {
            font-size: 12px;
        }
    </style>
</head>
<body>
    <div id="map"></div>
    <script>
        var map = L.map('map').setView([-37.81, 144.96], 11);
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(map);
        ${shapeLayers.join('\n')}
        var overlays = { ${overlays.join(', ')} };
        L.control.layers(null, overlays, { collapsed: false }).addTo(map);
    </script>
</body>
</html>`;

    const viewPath = path.resolve(outputDir, 'issue_shapes_map.html');
    fs.writeFileSync(viewPath, html, 'utf8');
    console.log(`Generated issue shapes map with ${shapesWithIssues.length} shapes: ${viewPath}`);
}

export function generateTripTimeMap(
    trip: GTFSTripRecord,
    shape: GTFSShapeRecord,
    estimatedPoints: EstimatedShapePoint[],
    outputDir: string
): void {
    if (estimatedPoints.length === 0) return;

    const estimator = new TripSimulator();
    const points = [...estimatedPoints].sort((a, b) => a.estimated_time_seconds - b.estimated_time_seconds);
    const minTime = points[0]!.estimated_time_seconds;
    const maxTime = points[points.length - 1]!.estimated_time_seconds;

    const html = `<!DOCTYPE html>
<html>
<head>
    <title>Trip Time Map - ${trip.trip_id}</title>
    <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" />
    <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></script>
    <style>
        body { margin: 0; padding: 0; font-family: Arial, sans-serif; }
        #map { width: 100vw; height: 100vh; }
        .controls {
            position: absolute;
            left: 12px;
            right: 12px;
            bottom: 12px;
            z-index: 1000;
            background: rgba(255, 255, 255, 0.96);
            border: 1px solid rgba(0, 0, 0, 0.18);
            border-radius: 10px;
            padding: 10px 12px;
            box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
        }
        .controls-row {
            display: flex;
            align-items: center;
            gap: 12px;
            flex-wrap: wrap;
        }
        #timeSlider { flex: 1 1 320px; }
        #timeLabel {
            min-width: 120px;
            font-weight: bold;
            font-size: 14px;
        }
        #metaLabel {
            font-size: 12px;
            color: #444;
        }
    </style>
</head>
<body>
    <div id="map"></div>
    <div class="controls">
        <div class="controls-row">
            <input id="timeSlider" type="range" min="${minTime}" max="${maxTime}" value="${minTime}" step="1" />
            <div id="timeLabel">${estimator.secondsToTime(minTime)}</div>
        </div>
        <div class="controls-row" style="margin-top: 6px; justify-content: space-between;">
            <div id="metaLabel">Trip ${trip.trip_id} | Shape ${shape.shape_id}</div>
            <div id="metaLabel">Blue = traveled, gray = remaining, red = current position</div>
        </div>
    </div>
    <script>
        const map = L.map('map');
        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(map);

        const points = ${JSON.stringify(points.map(point => ({
        lat: point.shape_pt_lat,
        lon: point.shape_pt_lon,
        seq: point.shape_pt_sequence,
        dist: point.shape_dist_traveled,
        time: point.estimated_time_seconds,
        label: point.estimated_time
    })))};
        const shapePath = ${JSON.stringify(shape.points.map(point => [point.shape_pt_lat, point.shape_pt_lon]))};

        const shapeLine = L.polyline(shapePath, { color: '#a1a1a1', weight: 4, opacity: 0.5 }).addTo(map);
        const traveledLine = L.polyline([], { color: '#2563eb', weight: 5, opacity: 0.95 }).addTo(map);
        const remainingLine = L.polyline([], { color: '#c7c7c7', weight: 3, opacity: 0.7, dashArray: '6 8' }).addTo(map);
        const currentMarker = L.circleMarker([points[0].lat, points[0].lon], {
            radius: 8,
            color: '#991b1b',
            weight: 3,
            fillColor: '#ef4444',
            fillOpacity: 1
        }).addTo(map);

        for (const point of points) {
            L.circleMarker([point.lat, point.lon], {
                radius: 4,
                color: '#1f2937',
                weight: 1,
                fillColor: '#ffffff',
                fillOpacity: 1
            }).bindPopup('Seq: ' + point.seq + '<br>Dist: ' + (point.dist || 0).toFixed(1) + 'm<br>Time: ' + point.label).addTo(map);
        }

        function formatTime(seconds) {
            const hours = Math.floor(seconds / 3600);
            const minutes = Math.floor((seconds % 3600) / 60);
            const secs = Math.floor(seconds % 60);
            return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
        }

        function interpolatePosition(timeSeconds) {
            if (timeSeconds <= points[0].time) {
                return { lat: points[0].lat, lon: points[0].lon };
            }

            if (timeSeconds >= points[points.length - 1].time) {
                const last = points[points.length - 1];
                return { lat: last.lat, lon: last.lon };
            }

            for (let index = 0; index < points.length - 1; index++) {
                const current = points[index];
                const next = points[index + 1];
                if (timeSeconds >= current.time && timeSeconds <= next.time) {
                    const span = Math.max(1, next.time - current.time);
                    const fraction = (timeSeconds - current.time) / span;
                    return {
                        lat: current.lat + ((next.lat - current.lat) * fraction),
                        lon: current.lon + ((next.lon - current.lon) * fraction)
                    };
                }
            }

            const last = points[points.length - 1];
            return { lat: last.lat, lon: last.lon };
        }

        function updateMap(timeSeconds) {
            let activeIndex = 0;
            for (let index = 0; index < points.length; index++) {
                if (points[index].time <= timeSeconds) {
                    activeIndex = index;
                } else {
                    break;
                }
            }

            const current = interpolatePosition(timeSeconds);
            traveledLine.setLatLngs(points.slice(0, activeIndex + 1).map(point => [point.lat, point.lon]));
            remainingLine.setLatLngs(points.slice(activeIndex).map(point => [point.lat, point.lon]));
            currentMarker.setLatLng([current.lat, current.lon]);
            document.getElementById('timeLabel').textContent = formatTime(timeSeconds);
        }

        const slider = document.getElementById('timeSlider');
        slider.addEventListener('input', event => updateMap(parseInt(event.target.value, 10)));

        updateMap(parseInt(slider.value, 10));
        map.fitBounds(shapeLine.getBounds(), { padding: [30, 30] });
    </script>
</body>
</html>`;

    const viewPath = path.resolve(outputDir, `trip_time_map_${trip.trip_id}.html`);
    fs.writeFileSync(viewPath, html, 'utf8');
    console.log(`Generated trip time map for ${trip.trip_id}: ${viewPath}`);
}
