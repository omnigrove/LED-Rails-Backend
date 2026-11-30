/**
 * Runtime shape of GTFS-realtime entities.
 *
 * Feeds are decoded to JSON with protobufjs (camelCase keys such as `tripId`), while `gtfs-types`
 * declares snake_case keys (`trip_id`). Some feeds use either, so both are optional here.
 */

export type TripDescriptor = {
    tripId?: string;
    trip_id?: string;
    routeId?: string;
    route_id?: string;
};

export type StopTimeEvent = { time?: number | string };

export type StopTimeUpdate = {
    stopId?: string;
    stop_id?: string;
    arrival?: StopTimeEvent;
    departure?: StopTimeEvent;
};

export type TripUpdate = {
    trip?: TripDescriptor;
    stopTimeUpdate?: StopTimeUpdate[];
};

export type VehiclePosition = {
    trip?: TripDescriptor;
    vehicle?: { id?: string; label?: string };
    position?: { latitude: number; longitude: number; speed?: number; bearing?: number };
    stopId?: string;
    stop_id?: string;
    timestamp?: number;
};

export type RealtimeEntity = {
    id: string;
    vehicle?: VehiclePosition;
    tripUpdate?: TripUpdate;
    trip_update?: TripUpdate;
};

export type RealtimeFeed = {
    entity?: RealtimeEntity[];
    response?: { entity?: RealtimeEntity[] };
};

export function getTripId(trip: TripDescriptor | undefined): string | undefined {
    return trip?.tripId ?? trip?.trip_id;
}

export function getRouteId(trip: TripDescriptor | undefined): string | undefined {
    return trip?.routeId ?? trip?.route_id;
}

export function getStopId(item: { stopId?: string; stop_id?: string } | undefined): string | undefined {
    return item?.stopId ?? item?.stop_id;
}

export function getTripUpdate(entity: RealtimeEntity): TripUpdate | undefined {
    return entity.tripUpdate ?? entity.trip_update;
}
