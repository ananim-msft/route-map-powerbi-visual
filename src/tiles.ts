/**
 * Slippy-map tile utilities: Web Mercator projection and tile coordinate math.
 * Used to render raster basemap tiles (Azure Maps) beneath the route overlay.
 *
 * The projection is zoom-level-derived: worldSize = TILE_SIZE * 2^zoom.
 * This ensures that tiles and route overlays scale together when zooming.
 */

export const TILE_SIZE = 256;

/** Convert latitude (degrees) to Web Mercator Y value in [0, 1] range. */
export function latToMercatorY(lat: number): number {
    const sinLat = Math.sin((lat * Math.PI) / 180);
    return 0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI);
}

/** Convert longitude (degrees) to Web Mercator X value in [0, 1] range. */
export function lonToMercatorX(lon: number): number {
    return (lon + 180) / 360;
}

/** Convert Mercator Y ([0,1]) back to latitude. */
export function mercatorYToLat(y: number): number {
    return (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
}

/** Convert Mercator X ([0,1]) back to longitude. */
export function mercatorXToLon(x: number): number {
    return x * 360 - 180;
}

/** Compute the appropriate zoom level given a bounding box and viewport size. */
export function computeZoom(
    minLat: number, maxLat: number,
    minLon: number, maxLon: number,
    viewWidth: number, viewHeight: number
): number {
    const yMin = latToMercatorY(maxLat); // Note: higher lat = smaller mercator Y
    const yMax = latToMercatorY(minLat);
    const xMin = lonToMercatorX(minLon);
    const xMax = lonToMercatorX(maxLon);

    const spanX = xMax - xMin || 1e-6;
    const spanY = yMax - yMin || 1e-6;

    const zoomX = Math.log2(viewWidth / (TILE_SIZE * spanX));
    const zoomY = Math.log2(viewHeight / (TILE_SIZE * spanY));

    const z = Math.min(zoomX, zoomY);
    return Math.max(1, Math.min(18, Math.floor(z)));
}

export interface TileInfo {
    tileX: number;
    tileY: number;
    zoom: number;
    /** Pixel position of this tile's top-left corner relative to the viewport. */
    screenX: number;
    screenY: number;
}

/**
 * Given a geographic bounding box and viewport, return the list of tiles
 * needed plus a zoom-consistent geo→pixel converter.
 *
 * The key change from the original design: the scale is derived from the
 * zoom level (worldSize = TILE_SIZE * 2^zoom) rather than from the bounding
 * box.  This means that zoom-in makes BOTH the tiles AND the route spread
 * apart on screen — true interactive zoom.
 */
export function computeTileLayout(
    minLat: number, maxLat: number,
    minLon: number, maxLon: number,
    viewWidth: number, viewHeight: number,
    padding: number = 0.3,
    zoomDelta: number = 0,
    panX: number = 0,
    panY: number = 0
): {
    tiles: TileInfo[];
    zoom: number;
    /** Convert lon/lat → pixel x/y in the viewport (already includes pan). */
    geoToPixel: (lon: number, lat: number) => [number, number];
} {
    // Expand bounding box by padding fraction
    const latSpan = maxLat - minLat || 1;
    const lonSpan = maxLon - minLon || 1;
    const pMinLat = Math.max(-85, minLat - latSpan * padding);
    const pMaxLat = Math.min(85, maxLat + latSpan * padding);
    const pMinLon = Math.max(-180, minLon - lonSpan * padding);
    const pMaxLon = Math.min(180, maxLon + lonSpan * padding);

    // Auto-fit zoom + user delta
    const baseZoom = computeZoom(pMinLat, pMaxLat, pMinLon, pMaxLon, viewWidth, viewHeight);
    const zoom = Math.max(1, Math.min(18, baseZoom + zoomDelta));
    const numTiles = Math.pow(2, zoom);
    const worldSize = TILE_SIZE * numTiles; // total world pixels at this zoom

    // Center of the data bounding box (unpadded) in Mercator [0,1]
    const centerMx = (lonToMercatorX(minLon) + lonToMercatorX(maxLon)) / 2;
    const centerMy = (latToMercatorY(maxLat) + latToMercatorY(minLat)) / 2;

    // Offset so bbox center sits at viewport center, plus user pan
    const offsetX = viewWidth / 2 - centerMx * worldSize + panX;
    const offsetY = viewHeight / 2 - centerMy * worldSize + panY;

    // geo→pixel: Mercator fraction * worldSize + offset
    const geoToPixel = (lon: number, lat: number): [number, number] => {
        const px = lonToMercatorX(lon) * worldSize + offsetX;
        const py = latToMercatorY(lat) * worldSize + offsetY;
        return [px, py];
    };

    // Determine which tiles are visible in the viewport
    // Viewport left edge in world pixels: -offsetX; right edge: viewWidth - offsetX
    const worldLeft = -offsetX;
    const worldRight = viewWidth - offsetX;
    const worldTop = -offsetY;
    const worldBottom = viewHeight - offsetY;

    const tileXMin = Math.max(0, Math.floor(worldLeft / TILE_SIZE));
    const tileXMax = Math.min(numTiles - 1, Math.floor(worldRight / TILE_SIZE));
    const tileYMin = Math.max(0, Math.floor(worldTop / TILE_SIZE));
    const tileYMax = Math.min(numTiles - 1, Math.floor(worldBottom / TILE_SIZE));

    const tiles: TileInfo[] = [];
    for (let ty = tileYMin; ty <= tileYMax; ty++) {
        for (let tx = tileXMin; tx <= tileXMax; tx++) {
            tiles.push({
                tileX: tx,
                tileY: ty,
                zoom,
                screenX: tx * TILE_SIZE + offsetX,
                screenY: ty * TILE_SIZE + offsetY,
            });
        }
    }

    return { tiles, zoom, geoToPixel };
}

/** Build a CARTO Voyager tile URL (roads, cities, labels — no API key needed). */
export function cartoTileUrl(z: number, x: number, y: number): string {
    const sub = ["a", "b", "c", "d"][(x + y) % 4];
    return `https://${sub}.basemaps.cartocdn.com/rastertiles/voyager/${z}/${x}/${y}@2x.png`;
}

/** Build an Azure Maps tile URL (road style). */
export function azureMapsTileUrl(z: number, x: number, y: number, subscriptionKey: string): string {
    return `https://atlas.microsoft.com/map/tile?api-version=2024-04-01&tilesetId=microsoft.base.road&zoom=${z}&x=${x}&y=${y}&subscription-key=${encodeURIComponent(subscriptionKey)}`;
}
