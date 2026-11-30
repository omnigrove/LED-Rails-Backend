import { type RealtimeEntity, type RealtimeFeed, getTripId, getTripUpdate } from './gtfsRealtime';
import * as fs from 'fs';
import * as path from 'path';
import * as protobuf from 'protobufjs';


// Import LED board API, track block loader, train tracking, and LED map generator
import {
    LEDRailsAPI,
    loadTrackBlocks,
    TrackBlockMap,
    updateTrackedTrains,
    TrainInfo,
    generateLedMap,
} from './trackBlocks';

import loadStopsMap from './platforms';

// Import cache helpers, train pairing logic, and logging
import { saveToCache, readFromCache } from './cache';
import { TrainPair, checkForTrainPairs } from './trainPairs';
import { log } from './customUtils';
import { downloadStaticGTFS, generateTimetableInWorker } from './staticGTFS';

/**
 * Configuration for a rail network, loaded from config.json
 */
interface RailNetworkConfig {
    GTFSRealtimeAPI: {
        url: Array<string>; // Endpoint for GTFS Realtime positions feed
        tripsUrl: Array<string> | undefined; // Endpoint for GTFS Realtime trips feed
        keyHeader?: string; // HTTP header name for API key
        key?: string; // API key (loaded from .env, not config.json)
        fetchIntervalSeconds: number; // How often to fetch updates
        format: string; // Structure of the response (e.g. "FeedMessage" or "GTFSRealtime")
        protocol: string; // Protocol of the response (e.g. "protobuf" or )
        customProtobufPath?: string; // Optional custom path to gtfs-realtime.proto file (defaults to project root gtfs-realtime.proto)
    };
    GTFSStaticAPI?: {
        url: string; // Endpoint for GTFS Static zip release
        keyHeader?: string; // HTTP header name for API key
        key?: string; // API key (loaded from .env, not config.json)
        fetchIntervalDays: number; // How often to fetch updates
        agencyFolders?: string[];
    };
    trainFilter: {
        entityID?: {
            start: number; // Start of numeric ID range
            end: number; // End of numeric ID range
        };
        trip_ID?: {
            includes?: Array<string>; // List of substrings to filter in trip_id
            excludes?: Array<string>; // List of substrings to exclude in trip_id
        };
    };
    processingOptions: {
        pairTrains?: boolean; // Whether to pair trains (for when 2 train vehicles run together as one train)
        cacheGTFS?: boolean; // Whether to cache GTFS entities
        cacheTrackedTrains?: boolean; // Whether to cache tracked trains
        cacheIntervalSeconds?: number; // How often to save cache
        timetableDwellTimeSeconds?: number; // Default dwell time for timetable stops when arrival and departure match
        displayThreshold: number; // Time in seconds to display trains after last update
        removeStaleVehiclesHours?: number; // How often to flush stale vehicles from tracked list
        mergeOnTripId?: boolean; // Match tracked trains by trip ID within 10 km when vehicle ID does not match, and merge existing duplicates
        removeMissingTrains?: boolean; // Remove tracked trains whose vehicle ID is no longer in the feed (trains with no vehicle ID are kept)
    };
    timetableOverrides?: {
        terminalBlocks: number[];
        routeTerminalBlocks: { [routeId: string]: number };
    };
    stops: { // Mapping of stop_id to stop_name and platform_id
        fileName: string; // Name of the stops.txt file (default: "stops.txt")
        stopAliases?: string; // Name of a JSON file mapping realtime stop_id to an extra stop_id to add to tracked trains' stops with the same time
    };
    trackBlocks: {
        fileName: string; // Name of the KML file containing track block polygons (default: "trackBlocks.kml")
    };
    routeColors?: {
        [routeKey: string]: string; // Hex colour (#rrggbb) for the map viewer, keyed by route_id (exact match, else longest key contained in route_id)
    };
    LEDRailsAPI: {
        APIVersions: Array<{
            version: string; // Supported PCB board revision
            blockRemap?: Array<{
                start: number; // Start block number for remapping
                end: number; // End block number for remapping
                offset: number; // Offset to apply for remapping
            }>;
        }>;
        randomizeTimeOffset?: boolean; // Whether to randomize time offset for display (used for WLG where all trains are updated simultaneously)
        colors: {
            [key: string]: [number, number, number]; // Mapping of route names to [R,G,B] color values
        };
        staticRouteColorKeys?: {
            [routeIdOrShortName: string]: string; // Static GTFS route_id or route_short_name to a key in colors (route_id is matched first; for feeds where static route_ids differ from realtime, or where short names are shared by different route types)
        };
    };
}

export class RailNetwork {
    id: string;
    configFolderPath: string;
    config: RailNetworkConfig;
    trackBlocks: TrackBlockMap | undefined;
    trackBlockBoundingBox: { minLat: number; maxLat: number; minLon: number; maxLon: number } | undefined;
    maxDisplayThreshold: number | undefined; // The maximum display threshold across all trackBlocks, used for more efficent train tracking
    stopsMap: Record<string, { stop_name: string; platform_code: string | undefined }> | undefined;
    stopAliases: Map<string, string> | undefined; // Realtime stop_id to the stop_id to add alongside it (undefined unless configured)

    entities: RealtimeEntity[] = [];
    ledRailsAPIs: LEDRailsAPI[] = [];

    trainPairs: TrainPair[] = [];
    invisibleTrains: string[] = [];
    trackedTrains: TrainInfo[] = [];
    trainEntities: RealtimeEntity[] = [];

    worstUpdateTimeMS: number | undefined; // A moving worst case average Time taken for the the full GTFS fetch

    /**
     * Constructs a RailNetwork instance from a config folder.
     *
     * Loads configuration, track blocks, cached train data, and initializes LED API objects.
     *
     * @param configFolderPath - Path to the folder containing config.json and .env
     */
    constructor(configFolderPath: string) {
        // Set the id of the rail network based on the name of the config folder
        this.id = path.basename(configFolderPath);
        this.configFolderPath = configFolderPath;

        // Synchronously read and parse the config JSON file (you can't use async in a constructor)
        const configFilePath = path.resolve(configFolderPath, 'config.json');
        this.config = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));

        // Set the API key from .env file (AKL=xxxx, WLG=yyyy, etc) before any requests are made
        const envKey = process.env[this.id];
        if (envKey !== undefined) {
            this.config.GTFSRealtimeAPI.key = envKey;
            if (this.config.GTFSStaticAPI) {
                this.config.GTFSStaticAPI.key = envKey;
            }
        }

        loadTrackBlocks(this);
        // Configuration for a rail network, loaded from config.json

        if (this.config.processingOptions.pairTrains) {
            this.trainPairs = readFromCache(this.id, 'trainPairs') || [];
        }

        if (this.config.processingOptions.cacheGTFS) {
            this.entities = readFromCache(this.id, 'entities') || [];
        }

        if (this.config.processingOptions.cacheTrackedTrains) {
            this.trackedTrains = readFromCache(this.id, 'trackedTrains') || [];
        }

        if (this.config.processingOptions.displayThreshold === undefined) {
            log(this.id, `displayThreshold not set in config, defaulting to 300 seconds`);
            this.config.processingOptions.displayThreshold = 300;
        }

        if (this.config.stops && this.config.stops.fileName) {
            const stopsPath = path.resolve(configFolderPath, this.config.stops.fileName);
            this.stopsMap = loadStopsMap(stopsPath);
        } else {
            this.stopsMap = undefined;
        }

        if (this.config.stops?.stopAliases) {
            const stopAliasesPath = path.resolve(configFolderPath, this.config.stops.stopAliases);
            this.stopAliases = new Map(Object.entries(JSON.parse(fs.readFileSync(stopAliasesPath, 'utf-8')) as Record<string, string>));
        } else {
            this.stopAliases = undefined;
        }

        if (this.config.LEDRailsAPI) {
            for (const { version, blockRemap } of this.config.LEDRailsAPI.APIVersions) {
                // Create color mapping for the LED display
                const IdToColor: Record<number, number[]> = {}; // Map color IDs to [R,G,B] values
                const routeToColorId: Record<string, number> = {}; // Maps route IDs to color IDs
                let colorId = 0; // Color IDs must be assigned from 0 sequentially (a limitation of the firmware)
                for (const [routeId, rgb] of Object.entries(this.config.LEDRailsAPI.colors)) {
                    IdToColor[colorId] = rgb;
                    routeToColorId[routeId] = colorId;
                    colorId++;
                }

                this.ledRailsAPIs.push({
                    routeToColorId,
                    url: `/${this.id.toLowerCase()}-ltm/${version}.json`,
                    blockRemap: blockRemap,
                    randomizeTimeOffset: this.config.LEDRailsAPI.randomizeTimeOffset || false,
                    updateInterval: this.config.GTFSRealtimeAPI.fetchIntervalSeconds,
                    output: {
                        version,
                        timestamp: 0,
                        update: this.config.GTFSRealtimeAPI.fetchIntervalSeconds,
                        colors: IdToColor,
                        updates: [],
                    },
                });
            }
        }

        if (this.config.processingOptions.cacheIntervalSeconds) {
            setInterval(() => { this.saveCache(); }, this.config.processingOptions.cacheIntervalSeconds * 1000);
        }

        if (this.config.processingOptions.removeStaleVehiclesHours) {
            this.removeStaleVehicles(); // Initial cleanup on startup
            setInterval(() => { this.removeStaleVehicles(); }, 3600 * 1000); // Run cleanup every hour
        }

        // if (this.config.GTFSStaticAPI && this.config.GTFSStaticAPI.fetchIntervalDays) {
        //     this.updateStaticGTFS(); // Initial check on startup
        //     setInterval(() => { this.updateStaticGTFS(); }, this.config.GTFSStaticAPI.fetchIntervalDays * 24 * 3600 * 1000);
        // }
    }

    /**
     * Downloads the static GTFS file and rebuilds the timetable when a new copy arrives.
     *
     * Static GTFS is only used to build timetables, which needs far more RAM and disk than a small production host has,
     * so this is skipped when NODE_ENV=production unless TIMETABLE_GENERATION_ONLY=1.
     */
    async updateStaticGTFS() {
        if (!this.config.GTFSStaticAPI || !this.config.GTFSStaticAPI.fetchIntervalDays) return;
        const generationOnly = process.env.TIMETABLE_GENERATION_ONLY === '1';
        if (process.env.NODE_ENV === 'production' && !generationOnly) return;

        const downloaded = await downloadStaticGTFS(
            this.id,
            this.config.GTFSStaticAPI.url,
            this.config.GTFSStaticAPI.fetchIntervalDays,
            this.config.GTFSStaticAPI.keyHeader,
            this.config.GTFSStaticAPI.key
        );
        if (downloaded || generationOnly) {
            await generateTimetableInWorker(this);
        }
        if (generationOnly) {
            console.log('[TIMETABLE DEBUG] Generation-only mode complete; exiting.');
            process.exit(0);
        }
    }

    /**
     * Updates GTFS data and LED board state for this network.
     *
     * Fetches new GTFS data, updates tracked trains, and refreshes LED API state.
     */
    async update() {
        const startTime = Date.now();
        await this.getGTFSRealtimeData();
        if (this.ledRailsAPIs.length > 0) {
            this.updateLEDRailsAPIs();
        }
        const endTime = Date.now();

        if (!this.worstUpdateTimeMS || endTime - startTime > this.worstUpdateTimeMS) {
            this.worstUpdateTimeMS = endTime - startTime;
        } else {
            // Add some smoothing to the worst case update time so it goes down over time
            this.worstUpdateTimeMS = this.worstUpdateTimeMS * 0.9 + (endTime - startTime) * 0.1;
        }

        if (this.config.processingOptions.cacheTrackedTrains) {
            saveToCache(this.id, 'trackedTrains', this.trackedTrains);
        }
    }

    async fetchFromAPI(network: this, URL: string): Promise<RealtimeFeed | undefined> {
        let response: Response;
        try {
            const { keyHeader, key } = network.config.GTFSRealtimeAPI;
            const headers = new Headers({
                'Accept': network.config.GTFSRealtimeAPI.protocol === 'protobuf' ? 'application/x-protobuf' : 'application/json,application',
                'Accept-Encoding': 'gzip, deflate, br',
            });
            if (keyHeader) headers.append(keyHeader, key ?? '');
            response = await fetch(URL, {
                headers,
                signal: AbortSignal.timeout(network.config.GTFSRealtimeAPI.fetchIntervalSeconds * 2 * 1000),
                redirect: 'follow',
            });
        } catch (error) {
            log(this.id, `Error fetching GTFS: ${(error as Error).message}`);
            return;
        }

        if (!response.ok) {
            log(this.id, `Failed to fetch from ${URL}: ${response.status} ${response.statusText}`);
            return;
        }

        let jsonData;

        if (this.config.GTFSRealtimeAPI.protocol === 'protobuf') {
            // Protobuf GTFS Realtime
            const buffer = Buffer.from(await response.arrayBuffer());

            // Load proto definition (assumes gtfs-realtime.proto is in project root)
            let protoPath = path.resolve(__dirname, 'gtfs-realtime.proto');
            if (this.config.GTFSRealtimeAPI.customProtobufPath) {
                protoPath = path.resolve(this.configFolderPath, this.config.GTFSRealtimeAPI.customProtobufPath);
            }
            let root;
            try {
                root = await protobuf.load(protoPath);
            } catch (err) {
                log(this.id, `Failed to load gtfs-realtime.proto: ${(err as Error).message}`);
                return;
            }
            const FeedMessageType = root.lookupType('transit_realtime.FeedMessage');
            try {
                jsonData = FeedMessageType.decode(buffer).toJSON();
            } catch (err) {
                log(this.id, `Failed to decode protobuf GTFS: ${(err as Error).message}`);
                return;
            }

            // Convert all timestamps from strings to numbers (Not sure why protobufjs decodes them as strings)
            if (jsonData?.entity) {
                for (const entity of jsonData.entity) {
                    if (entity.vehicle) {
                        if (entity.vehicle.timestamp) {
                            entity.vehicle.timestamp = Number(entity.vehicle.timestamp);
                        }
                    }
                }
            }

        } else {
            // JSON GTFS Realtime
            jsonData = response.json();
        }

        const freshData = jsonData as RealtimeFeed;
        return freshData;
    }

    /**
     * Fetches GTFS Realtime data, updates train entities, and tracks trains.
     *
     * Combines new entities with cached ones, removes duplicates, filters train entities,
     * handles train pairing and the resulting invisible trains, and updates tracked train positions and block assignments.
     *
     * @returns Promise<void>
     */
    async getGTFSRealtimeData() {
        // console.time(`[${this.id}] Fetched GTFS data...`);
        const positionPromises = this.config.GTFSRealtimeAPI.url.map(url => this.fetchFromAPI(this, url));

        const tripPromises = this.config.GTFSRealtimeAPI.tripsUrl
            ? this.config.GTFSRealtimeAPI.tripsUrl.map(url => this.fetchFromAPI(this, url))
            : [];

        const [positionResponses, tripResponses] = await Promise.all([
            Promise.all(positionPromises),
            Promise.all(tripPromises)
        ]);

        const allPositionEntities: RealtimeEntity[] = [];
        for (const response of positionResponses) {
            // Save to file
            // if (response) {
            //     const timestamp = Date.now();
            //     const outputPath = path.resolve(__dirname, 'gtfs_dumps', `${this.id}_${timestamp}.json`);
            //     fs.mkdirSync(path.dirname(outputPath), { recursive: true });
            //     fs.writeFileSync(outputPath, JSON.stringify(response, null, 2), 'utf-8');
            // }

            if (response?.response?.entity) {
                allPositionEntities.push(...response.response.entity);
            } else if (response?.entity) {
                allPositionEntities.push(...response.entity);
            }
        }

        if (this.config.GTFSRealtimeAPI.tripsUrl && tripResponses.length > 0) {
            for (const tripBatch of tripResponses) {
                if (tripBatch?.entity) {
                    for (const tripEntity of tripBatch.entity) {
                        const tripKey = getTripId(getTripUpdate(tripEntity)?.trip);
                        const matchingPositionEntity = allPositionEntities.find(posEntity => getTripId(posEntity?.vehicle?.trip) === tripKey);
                        const tripUpdate = getTripUpdate(tripEntity);
                        if (matchingPositionEntity && tripUpdate) {
                            matchingPositionEntity.tripUpdate = tripUpdate;
                        }
                    }
                }
            }
        }

        // Combine new entities with existing ones. SYD Vehicle ids change as freight trains pass signals, and trip ids
        // are shared or reassigned, so with mergeOnTripId the feed entity id identifies each train.
        if (allPositionEntities.length > 0) {
            const mergeOnTripId = this.config.processingOptions.mergeOnTripId ?? false;
            const combined = [...this.entities, ...allPositionEntities];
            if (mergeOnTripId) {
                const merged: RealtimeEntity[] = [];
                for (const e of combined) {
                    const vehicleId = e.vehicle?.vehicle?.id;
                    const index = merged.findIndex(m => m.id === e.id || (vehicleId !== undefined && m.vehicle?.vehicle?.id === vehicleId));
                    if (index >= 0) merged[index] = e;
                    else merged.push(e);
                }
                this.entities = merged;
            } else {
                this.entities = Array.from(
                    new Map(combined.map(e => [e.vehicle?.vehicle?.id, e])).values()
                );
            }
        }

        // Filter out train entities
        if (this.config.trainFilter) {
            if (this.config.trainFilter.entityID) {
                this.trainEntities = this.entities.filter(entity => {
                    if (!entity?.id || !this.config.trainFilter.entityID) return false;
                    const idNum = Number(entity.id);
                    return idNum >= this.config.trainFilter.entityID.start && idNum <= this.config.trainFilter.entityID.end;
                });

            } else if (this.config.trainFilter.trip_ID) {
                const { includes, excludes } = this.config.trainFilter.trip_ID;
                this.trainEntities = this.entities.filter(entity => {
                    const tripId = getTripId(entity.vehicle?.trip);

                    if (!tripId) return false;

                    if (excludes && excludes.some(exclude => tripId.includes(exclude))) {
                        return false;
                    }

                    if (includes && includes.length > 0) {
                        return includes.some(include => tripId.includes(include));
                    }

                    return true;
                });
            }
        } else {
            this.trainEntities = this.entities;
        }

        if (this.config.processingOptions.pairTrains) {
            const { invisibleTrainIds, trainPairs } = await checkForTrainPairs(this.trainEntities, this.trainPairs);
            this.invisibleTrains = invisibleTrainIds;
            this.trainPairs = trainPairs;
        } else {
            this.invisibleTrains = [];
        }

        this.trackedTrains = updateTrackedTrains(this, this.trackedTrains, this.trainEntities, this.invisibleTrains);
        // console.timeEnd(`[${this.id}] Fetched GTFS data...`);
    }

    /**
     * Updates the LED Rails API objects with the latest train block data.
     *
     * Iterates through all LED API objects and updates their state based on tracked trains and invisible trains.
     *
     * @returns Promise<void>
     */
    async updateLEDRailsAPIs() {
        for (let index = 0; index < this.ledRailsAPIs.length; index++) {
            const api = this.ledRailsAPIs[index];
            if (api) {
                this.ledRailsAPIs[index] = generateLedMap(api, this.trackedTrains, this.invisibleTrains, this.worstUpdateTimeMS);
            }
        }
    }

    /**
     * Saves GTFS entities and train pairs to cache if enabled in config.
     *
     * Persists the current GTFS entities and train pairs to cache files for later use.
     *
     * @returns Promise<void>
     */
    async saveCache() {
        if (this.config.processingOptions.cacheGTFS) {
            saveToCache(this.id, 'entities', this.entities);
        }
        if (this.config.processingOptions.pairTrains) {
            saveToCache(this.id, 'trainPairs', this.trainPairs);
        }
    }

    /**
     * Removes stale vehicles from the entities list.
     *
     * Vehicles that have not been updated are removed from tracking.
     */
    async removeStaleVehicles() {
        const hours = this.config.processingOptions.removeStaleVehiclesHours;
        if (hours) {
            const now = Date.now();

            // const initialEntityCount = this.entities.length;
            // const initialTrainCount = this.trackedTrains.length;

            this.entities = this.entities.filter(entity => {
                const vehicleTimestampMs = entity.vehicle?.timestamp ? entity.vehicle.timestamp * 1000 : 0;
                const ageMs = now - vehicleTimestampMs;
                const isFresh = ageMs <= hours * 3600 * 1000;
                return isFresh;
            });

            this.trackedTrains = this.trackedTrains.filter(train => {
                const trainTimestampMs = train.position.timestamp * 1000;
                const ageMs = now - trainTimestampMs;
                const isFresh = ageMs <= hours * 3600 * 1000;
                return isFresh;
            });

            // log(this.id, `Removed ${initialEntityCount - this.entities.length} stale entities and ${initialTrainCount - this.trackedTrains.length} stale trains from tracking.`);
        }
    }
}