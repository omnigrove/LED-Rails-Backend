import * as fs from 'fs';
import { BEARING_BUCKET_DEGREES, BlockSequence, GTFSStopRecord, MAX_BLOCK_OFFSET_SECONDS } from './gtfsTimetable';
import { type TrackBlockMap, platformServesStop } from './trackBlocks';

interface BlockRemapRule {
    start: number;
    end: number;
    offset: number;
}

const DIRECTION_SNAP_DEGREES = 45;
const BIDIRECTIONAL_MIN_SHARE = 0.27;
const BIDIRECTIONAL_MIN_COUNT = 20;

export function getAPIVersionName(version: string): string {
    const versionDigits = version.padStart(3, '0');
    return `V${versionDigits[0]}_${versionDigits[1]}_${versionDigits[2]}`;
}

export class HeaderGenerator {
    private outputPath: string;

    constructor(outputPath: string) {
        this.outputPath = outputPath;
    }

    private remapBlockNumber(blockNumber: number, blockRemap?: BlockRemapRule[]): number {
        for (const rule of blockRemap ?? []) {
            if (blockNumber >= rule.start && blockNumber <= rule.end) return blockNumber + rule.offset;
        }
        return blockNumber;
    }

    private getBlockStationName(blockNumber: number, trackBlocks?: TrackBlockMap, stops?: Map<string, GTFSStopRecord>): string | undefined {
        if (!trackBlocks || blockNumber === 0) return undefined;

        const directBlock = trackBlocks.get(blockNumber);
        const parentBlock = directBlock ?? [...trackBlocks.values()].find(block =>
            block.altBlock === blockNumber || block.platforms?.some(platform => platform.blockNumber === blockNumber)
        );

        const name = parentBlock?.name
            ?.replace(/^\s*\d+\s*-\s*/, '')
            .replace(/\s*\[[^\]]*\]\s*/g, ' ')
            .replace(/\r?\n/g, ' ')
            .trim();

        if (!name || !stops) return name;
        if (/\bto\b/.test(name)) return name.replace(/\s*Platform\s*\S+$/i, '').replace(/\s*Station\s*$/i, '') + ' Station';

        const platform = [...trackBlocks.values()]
            .flatMap(block => block.platforms ?? [])
            .find(p => p.blockNumber === blockNumber);
        const platformCode = platform?.stop_ids?.filter(stopId => platformServesStop(platform, stopId)).map(stopId => stops.get(stopId)?.platform_code).find(code => code);
        return platformCode ? `${name.replace(/\s*Station\s*$/, '')} Platform ${platformCode}` : name;
    }

    private shortenStopName(stopName: string): string {
        return stopName.replace(/\s+Station,/, '').replace(/,\s*/g, ' ').trim();
    }

    public generateJson(blockSchedule: BlockSequence[], trackBlocks?: TrackBlockMap, serviceDate?: string, stops?: Map<string, GTFSStopRecord>, blockRemap?: BlockRemapRule[]): void {
        const sortedBlockSchedule = [...blockSchedule].sort((a, b) => {
            const routeComparison = (a.routeId || '').localeCompare(b.routeId || '');
            return routeComparison || b.startTimes.length - a.startTimes.length;
        });

        const routes = sortedBlockSchedule.map(trip => ({
            routeId: trip.routeId ?? null,
            routeShortName: trip.routeShortName ?? null,
            routeName: trip.routeLongName || trip.id || 'Unknown_Route',
            routeDescription: trip.startStation && trip.endStation
                ? `${this.shortenStopName(trip.startStation)} to ${this.shortenStopName(trip.endStation)}`
                : null,
            color: trip.color ?? [255, 255, 255],
            startTimes: trip.startTimes,
            blocks: trip.blocks.map(block => ({
                offsetSeconds: block.offsetSeconds,
                blockNumber: this.remapBlockNumber(block.blockNumber, blockRemap),
                stationName: this.getBlockStationName(block.blockNumber, trackBlocks, stops) ?? null,
            })),
            stops: (trip.stopBlocks ?? []).map(stop => ({
                blockNumber: this.remapBlockNumber(stop.blockNumber, blockRemap),
                stationName: this.getBlockStationName(stop.blockNumber, trackBlocks, stops) ?? null,
            })),
        }));

        const date = this.formatServiceDate(serviceDate);

        fs.writeFileSync(this.outputPath, JSON.stringify({ date, generatedAt: new Date().toISOString(), routes }, null, 2), 'utf8');
    }

    private remapBearingCounts(bearingCounts: Map<number, number[]>, blockRemap?: BlockRemapRule[]): Map<number, number[]> {
        const remapped = new Map<number, number[]>();
        for (const [blockNumber, counts] of bearingCounts) {
            const remappedNumber = this.remapBlockNumber(blockNumber, blockRemap);
            const existing = remapped.get(remappedNumber);
            remapped.set(remappedNumber, existing ? existing.map((count, i) => count + (counts[i] ?? 0)) : [...counts]);
        }
        return remapped;
    }

    public generateBlockBearingsJson(bearingCounts: Map<number, number[]>, serviceDate?: string, blockRemap?: BlockRemapRule[]): void {
        const blocks = Object.fromEntries(this.remapBearingCounts(bearingCounts, blockRemap));
        const date = this.formatServiceDate(serviceDate);

        fs.writeFileSync(this.outputPath, JSON.stringify({ date, generatedAt: new Date().toISOString(), bucketDegrees: BEARING_BUCKET_DEGREES, blocks }, null, 2), 'utf8');
    }

    // Spreads each 10° bucket across the 45° sectors it overlaps by arc length, so every sector gets its full arc and 0/360 wraps correctly.
    private suggestDirections(bucketCounts: number[]): number[] {
        const sectorCount = 360 / DIRECTION_SNAP_DEGREES;
        const sectors = new Array<number>(sectorCount).fill(0);
        bucketCounts.forEach((count, i) => {
            const bucketStart = i * BEARING_BUCKET_DEGREES;
            const bucketEnd = bucketStart + BEARING_BUCKET_DEGREES;
            for (let sector = 0; sector < sectorCount; sector++) {
                const sectorStart = sector * DIRECTION_SNAP_DEGREES - DIRECTION_SNAP_DEGREES / 2;
                const sectorEnd = sectorStart + DIRECTION_SNAP_DEGREES;
                for (const shift of [-360, 0, 360]) {
                    const overlap = Math.min(bucketEnd + shift, sectorEnd) - Math.max(bucketStart + shift, sectorStart);
                    if (overlap > 0) sectors[sector]! += count * overlap / BEARING_BUCKET_DEGREES;
                }
            }
        });

        const total = sectors.reduce((sum, count) => sum + count, 0);
        if (total === 0) return [];

        let primary = 0;
        for (let sector = 1; sector < sectorCount; sector++) {
            if (sectors[sector]! > sectors[primary]!) primary = sector;
        }

        const directions = [primary * DIRECTION_SNAP_DEGREES];
        const opposite = (primary + sectorCount / 2) % sectorCount;
        const oppositeCount = sectors[opposite]!;
        if (oppositeCount >= BIDIRECTIONAL_MIN_COUNT && oppositeCount / total >= BIDIRECTIONAL_MIN_SHARE) {
            directions.push(opposite * DIRECTION_SNAP_DEGREES);
        }
        return directions;
    }

    public generateBlockDirectionsJson(bearingCounts: Map<number, number[]>, serviceDate?: string, blockRemap?: BlockRemapRule[]): void {
        const blocks: Record<number, number[]> = {};
        for (const [blockNumber, counts] of this.remapBearingCounts(bearingCounts, blockRemap)) {
            const directions = this.suggestDirections(counts);
            if (directions.length > 0) blocks[blockNumber] = directions;
        }
        const date = this.formatServiceDate(serviceDate);

        fs.writeFileSync(this.outputPath, JSON.stringify({ date, generatedAt: new Date().toISOString(), directionSnapDegrees: DIRECTION_SNAP_DEGREES, blocks }, null, 2), 'utf8');
    }

    private formatServiceDate(serviceDate?: string): string | null {
        return serviceDate && /^\d{8}$/.test(serviceDate)
            ? `${serviceDate.slice(0, 4)}-${serviceDate.slice(4, 6)}-${serviceDate.slice(6, 8)}`
            : null;
    }

    public generate(blockSchedule: BlockSequence[], trackBlocks?: TrackBlockMap, blockRemap?: BlockRemapRule[]): void {
        let headerContent = `// Auto-generated by HeaderGenerator.ts\n`;
        headerContent += `#pragma once\n\n`;
        headerContent += `#include <cstdint>\n`;
        // Assuming CRGB and TrainRoute, TimetableEntry are defined somewhere else, otherwise might need another include.
        headerContent += `\n`;

        const classNames: string[] = [];
        const routePatternCounts = new Map<string, number>();
        const sortedBlockSchedule = [...blockSchedule].sort((a, b) => {
            const routeComparison = (a.routeId || '').localeCompare(b.routeId || '');
            return routeComparison || b.startTimes.length - a.startTimes.length;
        });

        for (let i = 0; i < sortedBlockSchedule.length; i++) {
            const trip = sortedBlockSchedule[i]!;
            const sanitizedName = (trip?.routeLongName || trip?.id || 'Unknown_Route').replace(/[^a-zA-Z0-9_]/g, '_');
            const routeName = /^[0-9]/.test(sanitizedName) ? `X${sanitizedName}` : sanitizedName;
            const patternNumber = (routePatternCounts.get(routeName) || 0) + 1;
            routePatternCounts.set(routeName, patternNumber);
            const className = `${routeName}_Stop_Pattern_${patternNumber}`;
            classNames.push(className);

            const colorR = trip.color ? trip.color[0] : 255;
            const colorG = trip.color ? trip.color[1] : 255;
            const colorB = trip.color ? trip.color[2] : 255;

            const startTimesStr = trip.startTimes.join(', ');

            let blocksStr = '';
            for (let blockIndex = 0; blockIndex < trip.blocks.length; blockIndex++) {
                const block = trip.blocks[blockIndex]!;
                if (block.offsetSeconds < 0 || block.offsetSeconds > MAX_BLOCK_OFFSET_SECONDS) {
                    throw new Error(`Block offset ${block.offsetSeconds} for ${className} is outside the firmware int16 range 0..${MAX_BLOCK_OFFSET_SECONDS}`);
                }
                const stationName = this.getBlockStationName(block.blockNumber, trackBlocks);
                const comment = stationName && !/^\d+$/.test(stationName) ? ` // ${stationName}` : '';
                const outputBlockNumber = this.remapBlockNumber(block.blockNumber, blockRemap);
                blocksStr += `\t\t{ ${block.offsetSeconds}, ${outputBlockNumber} },${comment}\n`;
            }

            headerContent += `class ${className} : public TrainRoute {\n`;
            headerContent += `  public:\n`;
            headerContent += `\tRouteSpan<TimetableEntry> getEntries() const override {\n`;
            headerContent += `\t\treturn timetable;\n`;
            headerContent += `\t}\n\n`;

            headerContent += `\tCRGB getColor() const override {\n`;
            headerContent += `\t\treturn CRGB(${colorR}, ${colorG}, ${colorB});\n`;
            headerContent += `\t}\n\n`;

            headerContent += `\tRouteSpan<uint32_t> getStartTimes() const override {\n`;
            headerContent += `\t\tstatic constexpr uint32_t startTimes[] = {\n`;
            headerContent += `\t\t\t${startTimesStr}\n`;
            headerContent += `\t\t};\n`;
            headerContent += `\t\treturn startTimes;\n`;
            headerContent += `\t}\n\n`;

            headerContent += `  private:\n`;
            headerContent += `\tstatic inline constexpr TimetableEntry timetable[] = {\n`;
            headerContent += blocksStr;
            headerContent += `\t};\n`;
            headerContent += `};\n\n\n`;
        }

        if (classNames.length > 0) {
            headerContent += classNames.map(name => `static const ${name} inst_${name};`).join('\n') + '\n\n';
        }

        headerContent += `// === Global List of Routes ===\n`;
        headerContent += `inline RouteSpan<const TrainRoute*> getAllRoutes() {\n`;
        headerContent += `\tstatic const TrainRoute* const routes[] = {\n`;
        headerContent += classNames.map(name => `\t\t&inst_${name}`).join(',\n') + '\n';
        headerContent += `\t};\n`;
        headerContent += `\treturn routes;\n`;
        headerContent += `}\n`;

        fs.writeFileSync(this.outputPath, headerContent, 'utf8');
        // console.log(`Generated header file at ${this.outputPath}`);
    }
}