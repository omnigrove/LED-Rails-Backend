# Track block KML format

`trackBlocks.kml` defines the geographic polygons used to assign trains to LED board track blocks. The file is standard KML with a small project-specific format in each placemark name and, optionally, its description.

The loader is implemented in [trackBlocks.ts](trackBlocks.ts). Each city normally keeps its file in `railNetworks/<CITY>/trackBlocks.kml` and selects it through the `trackBlocks.fileName` property in that city's `config.json`.

If the configured KML file does not exist, the loader falls back to `railNetworks/<CITY>/trackBlocks.json` (an array of block objects in the same shape as the parsed result). If neither file exists, the network runs without track blocks.

KML is the Google Earth file format used here and is based on XML. The examples use literal `"` characters in `<description>` element text; they are valid XML because they are not being used as attribute delimiters.

## Quick reference

A simple block only needs a numeric name and a polygon:

```xml
<Placemark>
  <name>100 - Swanson</name>
  <Polygon>
    <outerBoundaryIs>
      <LinearRing>
        <coordinates>
          174.5736,-36.8662,0 174.5776,-36.8666,0 174.5777,-36.8662,0 174.5736,-36.8662,0
        </coordinates>
      </LinearRing>
    </outerBoundaryIs>
  </Polygon>
</Placemark>
```

A block can also have platform definitions in its description:

```xml
<Placemark>
  <name>100 - Richmond</name>
  <description>100,"12253",Default,288deg,[aus:vic:vic-02-SHM:]
101,"12254",Default,108deg,[aus:vic:vic-02-SHM:]</description>
  <Polygon>
    <!-- polygon coordinates -->
  </Polygon>
</Placemark>
```

Because the descriptions are XML element text, literal double quotes are valid and are used throughout this document.

## KML structure

The loader searches for `Folder` elements and reads every `Placemark` inside them. KML styles, folder names, icons, and descriptions intended only for visual display are not otherwise used.

Each usable placemark should contain:

- `<name>`: a non-empty name containing a decimal block number.
- `<Polygon>` with a `<coordinates>` element: the block boundary.
- Optional `<description>`: one platform definition per non-empty line.

Placemark names without a block number are skipped. Placemarks without valid coordinates are logged and skipped.

### Coordinates

Coordinates use the normal KML order:

```text
longitude,latitude[,altitude] longitude,latitude[,altitude] ...
```

The loader uses only longitude and latitude. Separate coordinate tuples are separated by whitespace. Use a closed polygon with at least three valid points; the first and last point should normally be identical.

## Placemark name

The name is both the human-readable label shown in Google Earth and a compact set of optional parameters. The parser searches the complete name, but putting the base block number first makes the result unambiguous.

```text
<block> [ +<alternative-block> ] [ {TIME<seconds} ] [ [<route-rules>] ] [ human-readable label ]
```

For example:

```text
106 +107 {TIME<900} [EAST-201,!OUT-OF-SERVICE] - Example siding
```

### Name parameters

| Syntax | Meaning | Details |
| --- | --- | --- |
| `106` | Base block number | The first sequence of decimal digits in the name becomes the placemark's block number. This is the map key and the normal LED block number. |
| `+107` | Alternative block | The digits after `+` become an alternative output block. Used in AKL and WLG, this is an overflow LED for a non-platform block when more than one train occupies the polygon. The second and third trains can be assigned this block; it does not need its own polygon. Alternative blocks are not planned for use from MEL onwards. |
| `{TIME<900}` | Display threshold | Number of seconds after the train's last position update before it is treated as stale while assigned to this block. The token is case-sensitive: use uppercase `TIME`, a literal `<`, and digits. The configured `processingOptions.displayThreshold` is used when this is absent. The parser does not recognize the older-looking `{TIME>900}` form. |
| `[EAST-201,!OUT-OF-SERVICE]` | Route rules | Restricts which route IDs may use the polygon. Rules beginning with `!` are exclusions; all other rules are inclusions. Matching uses substring matching, not exact equality. |
| `Station name` | Display label and priority signal | Any run of at least three ASCII letters anywhere in the name sets the block's `priority` flag. This includes ordinary station labels and route names. Priority affects the order in which overlapping blocks are checked. |

Name parameters can be combined. The parser finds the optional tokens anywhere in the name, although the examples above are the recommended layout.

### Route rules in a name

Route rules use a comma-separated list inside square brackets:

```text
[ROUTE_A,ROUTE_B,!ROUTE_C]
```

The matching behavior is:

1. An excluded rule that is contained in the train route rejects the block.
2. If there are inclusion rules, at least one must be contained in the train route.
3. If there are only exclusions, every non-excluded route is allowed.
4. If no route rules are present, every route is allowed.

Route restrictions on the placemark are applied before platform matching. An empty `[]` is not a valid parsed route list; omit the brackets when no restriction is needed.

### Alternative blocks

Alternative blocks are a network-specific overflow mechanism. In AKL and WLG, they are used as an additional LED position when more than one train is inside a block that has no platform definitions. The first train stays on the parent block, and the second and, where applicable, third train use the same `+` block. Additional trains are marked invisible. The trains are sorted by route, with `OUT-OF-SERVICE` last, before this assignment is made.

From MEL onwards, alternative blocks are not planned for use. MEL and future network definitions should use platform definitions or other explicit block mappings instead. The parser still recognizes `+N`, so do not add an alternative block to a MEL-or-later placemark unless that network's configuration explicitly requires it.

## Description platform format

A non-empty `<description>` is interpreted as a list of platform definitions. Each non-empty line represents one platform associated with the placemark polygon.

Use this recommended line format:

```text
<platform-block>,<stop-ids>,[Default],[<bearing>],[<route-rules>]
```

Example:

```text
100,"12253",Default,288deg,[aus:vic:vic-02-SHM:],
101,"12254";"12255",Default,108deg,[aus:vic:vic-02-SHM:],
102,"12256",
```

Commas inside square brackets are kept inside the route field. A trailing comma is harmless. Spaces around fields are trimmed.

The parser uses the first two comma-separated fields positionally and looks for `Default`, a bearing, and a bracketed route list in the remaining fields. Keep the first two fields in the order shown even though the later recognized fields can technically appear in another order.

### Platform fields

| Field | Example | Meaning |
| --- | --- | --- |
| Platform block | `100` | Required decimal number in the first field. This is the specific block number assigned to a train when it matches this platform. When a description is present, the parent placemark block should normally also appear as one platform definition. |
| Stop IDs | `"12253";"12254"` | GTFS `stop_id` values in the second field. Quoted values are collected from the field; semicolon-separated unquoted values are also accepted as a fallback. Use the exact IDs from the city's stops data. |
| Excluded stop IDs | `"12253";!"12256"` | A stop ID prefixed with `!` is excluded from this platform, so it is not used to match this platform even if it appears in another platform's stop list. Use this when a stop ID is shared by platforms in the same block. The same applies to the semicolon fallback, e.g. `12253;!12256`. Excluded IDs are also stored in the JSON `excluded_stop_ids` array. |
| `Default` | `Default` | Marks the platform as a fallback when no upcoming stop ID matches. The token is case-sensitive. |
| Bearing | `288deg` | Optional direction in degrees. The accepted form is an optional minus sign, decimal digits, and lowercase `deg`, such as `-72deg` or `288deg`. Values are normalized to `0` through `359`; negative values are made positive before normalization. |
| Route rules | `[ROUTE_A,!ROUTE_B]` | Optional route restrictions using the same inclusion and exclusion behavior as name route rules. |

A platform line with no stop IDs can still be used as a default platform:

```text
100,,Default,288deg,
```

The parser accepts a line with no optional fields, but an invalid or missing first field becomes platform block `0`, so malformed lines should be removed rather than left in the description.

### Platform selection order

When a train is inside the parent polygon, the loader chooses a platform in this order:

0. Platforms are filtered first. A platform is dropped if the train's route is not allowed by its route rules, or if the train's next stop (the first entry in its upcoming stops) is listed in its excluded stop IDs. A dropped platform is skipped in every later step, including the default fallbacks.
1. It checks the train's upcoming stop IDs against platform stop IDs, ignoring excluded IDs. The first matching platform in description order wins.
2. If no stop matches, it checks default platforms with a bearing. The train heading must be within 90 degrees of the platform bearing.
3. If that still fails, it uses the first default platform without a bearing.

If a placemark has a description but none of its platform definitions matches, the train is not assigned to that parent block as a fallback. Include an appropriate `Default` platform for trains whose stop data may be missing or whose stop is not listed.

Bearings in the same parent block are expected to be equal or 180 degrees apart. The loader logs inconsistent bearings. Although `0deg` is parsed and normalized correctly, the current platform-selection checks treat a numeric bearing of zero as if no bearing was supplied; use care with northbound `0deg` definitions.

## Matching and precedence

The train position is tested against each polygon using a point-in-polygon check. Blocks are loaded into a map keyed by their base block number.

Before the map is searched, blocks are sorted in this order:

1. Blocks with name route rules.
2. Blocks whose names set the `priority` flag.
3. All remaining blocks.

This ordering matters when polygons overlap. Avoid duplicate base block numbers: later map entries overwrite earlier entries, and the loader logs the duplicate numbers.

For a block without a description, a train inside the polygon is assigned directly to the parent block. For a block with platform definitions, the parent block is used for the polygon test and the selected platform block becomes the train's current LED block.

## Display thresholds

The global fallback is configured in the city's `config.json`:

```json
{
  "processingOptions": {
    "displayThreshold": 900
  }
}
```

A `{TIME<seconds}` value in a placemark name overrides that fallback for trains assigned to the block. Platform assignments inherit the parent placemark's threshold; thresholds are not defined per platform line.

The loader also writes the parsed result to `railNetworks/<CITY>/trackBlocks_debug.json` at startup. This file is useful for checking the block number, platform list, route restrictions, threshold, alternative block, and parsed polygon after editing the KML.

## Complete example

```xml
<Placemark>
  <name>106 +107 {TIME<600} [EAST-201,!OUT-OF-SERVICE] - Example overflow block</name>
  <Polygon>
    <tessellate>1</tessellate>
    <outerBoundaryIs>
      <LinearRing>
        <coordinates>
          174.6000,-36.8700,0 174.6010,-36.8700,0 174.6010,-36.8690,0 174.6000,-36.8690,0 174.6000,-36.8700,0
        </coordinates>
      </LinearRing>
    </outerBoundaryIs>
  </Polygon>
</Placemark>
```

This example defines parent block `106`, alternative block `107`, a 600-second threshold, and a parent route restriction. Because it has no description or platform definitions, it models the AKL/WLG overflow pattern: the first train uses `106`, and the second and third trains can use `107`. The name contains letter groups of at least three characters, so the current parser also marks it as a priority block.

## Editing checklist

- Keep each city file at `railNetworks/<CITY>/trackBlocks.kml` unless `config.json` points elsewhere.
- Give every placemark a unique base block number and a human-readable name.
- Use closed polygons with at least three valid coordinate points.
- Use exact GTFS stop IDs in platform descriptions.
- Add a `Default` platform when a described polygon needs a fallback assignment.
- Use lowercase `deg` and the supported `{TIME<seconds}` syntax.
- Keep commas inside route lists inside square brackets.
- Check startup logs and `trackBlocks_debug.json` after editing.
