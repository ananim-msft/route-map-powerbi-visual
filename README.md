# Route Map Visual for Power BI

This repository contains a reusable Power BI custom visual for rendering route paths on a map with:

- Pan and zoom interaction
- Direction arrows along route segments
- Status-based waypoint coloring
- Origin/destination markers
- Tooltip details (city, status, timestamp, coordinates, bearing)

The project is prepared so another team can adopt it directly, update branding, and ship it in their own environment.

## Quick Start

```powershell
npm install
npx pbiviz package
```

After packaging, use the `.pbiviz` file in `dist/`.

## Use As-Is (No Build Needed)

If you only want to use the visualization, you do not need to run any source code.

1. Download the `.pbiviz` file from `dist/` (or from your release artifact).
2. Import it directly into Power BI Desktop.
3. Start using it in reports.

The source code is included only for teams who want to enhance behavior, styling, fields, or packaging metadata.

![Route Map Visual in Power BI](docs/images/visual-preview.png)

## Prerequisites

- Node.js 18+
- npm 9+
- Power BI Desktop (for local testing)
- Azure Maps subscription key (for basemap tiles)

`pbiviz` and `typescript` are installed via `devDependencies` and run with `npx`.

## Repository Layout

```text
assets/
  icon.png
dist/
  *.pbiviz
docs/
  images/
    visual-preview.png
    admin-portal-upload.png
sample-data/
  route_mock.csv
src/
  visual.ts
  tiles.ts
  utils.ts
  worldmap.ts
style/
  visual.less
capabilities.json
pbiviz.json
package.json
tsconfig.json
README.md
```

## What to Commit

This repo is configured to keep published content focused.

Commit these:
- Source files (`src/`, `style/`)
- Visual metadata and config (`pbiviz.json`, `capabilities.json`, `package.json`, `package-lock.json`, `tsconfig.json`)
- Packaged visual (`dist/*.pbiviz`)
- Documentation (`README.md`)

Do not commit:
- `node_modules/`
- `.tmp/`
- Other build artifacts in `dist/` (only `.pbiviz` is included)

## Build and Package

Install dependencies:

```powershell
npm install
```

Type-check:

```powershell
npx tsc --noEmit
```

Create package:

```powershell
npx pbiviz package
```

Expected output pattern:

```text
dist/routeMapVisual2026A13.<version>.pbiviz
```

## Add the Visual in Power BI

1. Open Power BI Desktop.
2. In the Visualizations pane, select `...`.
3. Select `Import a visual from a file`.
4. Choose the `.pbiviz` file from `dist/`.

## Approve for Organization (Microsoft Fabric Admin Portal)

Use these steps to make the visual available to users as an approved organizational visual.

1. Open the [Microsoft Fabric Admin Portal](https://app.fabric.microsoft.com/admin-portal) as a Fabric/Power BI administrator.
2. In the left sidebar, go to **Organizational visuals**.
3. Select **Add visual** → **Upload from file**.
4. In the **Visual Settings** panel that opens, browse to the `.pbiviz` file from `dist/`.
5. Enter a **Visual name** (the name users will see in the gallery).
6. Optionally upload an icon and add a description.
7. Select **Add** to confirm.
8. The visual becomes available to all users in your tenant immediately.

![Fabric Admin Portal – Organizational Visual upload dialog](docs/images/admin-portal-upload.png)

> **Note:** If you do not see **Organizational visuals** in the sidebar, your admin account may need the Fabric Administrator role. Also verify that **Power BI visuals** is enabled under **Tenant settings → Integration settings**.

## Sample Data

The file `sample-data/route_mock.csv` contains two example routes (Atlanta → Charlotte and Charleston → Nashville) that demonstrate the expected data structure. Load it into Power BI Desktop as a text/CSV source and map columns to the field wells to see the visual working immediately.

Column layout:

| Column | Maps to field well |
|---|---|
| `RouteID` | Route ID |
| `PointSequence` | Point Sequence |
| `Latitude` | Latitude |
| `Longitude` | Longitude |
| `DirectionBearing` | Direction Bearing |
| `City` | City |
| `Status` | Status |
| `Timestamp` | Timestamp |

## Data Roles

The visual expects a flat table with one row per waypoint.

- `routeId` (required): route identifier
- `latitude` (required): latitude coordinate
- `longitude` (required): longitude coordinate
- `sequence` (required): waypoint order within a route
- `bearing` (optional): direction in degrees
- `city` (optional): location label
- `status` (optional): route status at that point
- `timestamp` (optional): event date/time

All data roles are declared as `Grouping` to avoid Power BI numeric aggregation on coordinates.

## Azure Maps Setup

1. Create an Azure Maps account.
2. Copy a subscription key.
3. In the report visual format pane, open `Map`.
4. Paste the key into `Azure Maps Subscription Key`.

The visual declares WebAccess for:

- `https://atlas.microsoft.com`

## Customization Guide

Common edits:

- Update route colors: edit `STATUS_COLORS` and `ROUTE_PALETTE` in `src/visual.ts`.
- Change default line/arrow settings: edit formatting defaults near the top of `src/visual.ts`.
- Add another field role: update `capabilities.json`, then parse/display it in `src/visual.ts`.
- Change map tile source details: edit URL builders in `src/tiles.ts`.

## Code Notes

The codebase includes explanatory comments in all core rendering and map math flows.

Primary files to review first:

- `src/visual.ts`: update cycle, rendering, interaction, tooltip behavior
- `src/tiles.ts`: projection, zoom, tile layout math
- `src/utils.ts`: bearing and bearing interpolation helpers

## Privacy and Reuse

This repository has been prepared for broad reuse:

- Project naming in metadata is neutral
- No environment-specific local machine paths in project files
- Author metadata is retained in `pbiviz.json` for package attribution

Before publishing from your own organization, you may optionally update:

- `pbiviz.json` author/support metadata
- Visual icon in `assets/icon.png`
- Visual display name and description in `pbiviz.json`

## Maintenance Checklist

Use this checklist before release:

1. Run `npm install`.
2. Run `npx tsc --noEmit`.
3. Run `npx pbiviz package`.
4. Verify the output `.pbiviz` in `dist/` opens in Power BI Desktop.
5. Commit source and one packaged `.pbiviz`.

## Author

- Name: Ananya Nimbalkar
- Email: animbalkar@microsoft.com
