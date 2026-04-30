import powerbi from "powerbi-visuals-api";
import VisualConstructorOptions = powerbi.extensibility.visual.VisualConstructorOptions;
import VisualUpdateOptions = powerbi.extensibility.visual.VisualUpdateOptions;
import IVisual = powerbi.extensibility.visual.IVisual;
import IVisualHost = powerbi.extensibility.visual.IVisualHost;
import ISelectionManager = powerbi.extensibility.ISelectionManager;
import ISelectionId = powerbi.visuals.ISelectionId;
import DataView = powerbi.DataView;
import DataViewTable = powerbi.DataViewTable;
import VisualTooltipDataItem = powerbi.extensibility.VisualTooltipDataItem;
import ITooltipService = powerbi.extensibility.ITooltipService;
import VisualObjectInstanceEnumeration = powerbi.VisualObjectInstanceEnumeration;
import EnumerateVisualObjectInstancesOptions = powerbi.EnumerateVisualObjectInstancesOptions;
import VisualObjectInstance = powerbi.VisualObjectInstance;

import { computeBearing, interpolateBearing } from "./utils";
import { computeTileLayout, azureMapsTileUrl, TILE_SIZE } from "./tiles";

// ────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────

interface RoutePoint {
    routeId: string;
    lat: number;
    lon: number;
    seq: number;
    bearing?: number;
    city?: string;
    status?: string;
    timestamp?: string;
    x: number;
    y: number;
    selectionId: ISelectionId;
}

/**
 * Lightweight point type used for path rendering only.
 * Includes screen coordinates and optional bearing but no data-model fields.
 * Used for densified (interpolated) midpoints that exist purely for smoother
 * Bézier curves — they don't appear in tooltips, selection, or hit-testing.
 */
interface PathPoint {
    x: number;
    y: number;
    bearing?: number;
}

/** Status → color mapping for waypoint indicators */
const STATUS_COLORS: Record<string, string> = {
    "departed": "#0078D4",
    "in transit": "#107C10",
    "delayed": "#D83B01",
    "arrived": "#FFB900",
};
const STATUS_DEFAULT_COLOR = "#6B6B6B";

/** Palette for distinguishing multiple routes. */
const ROUTE_PALETTE = [
    "#0078D4", "#E83E8C", "#107C10", "#FFB900", "#D83B01",
    "#8764B8", "#00B7C3", "#6B6B6B", "#C239B3", "#004E8C",
];

const SVG_NS = "http://www.w3.org/2000/svg";

// ────────────────────────────────────────────────────────────────
// Visual
// ────────────────────────────────────────────────────────────────

export class Visual implements IVisual {
    private host: IVisualHost;
    private container: HTMLDivElement;
    private tileLayer: HTMLDivElement;
    private svg: SVGSVGElement;
    private selectionManager: ISelectionManager;
    private tooltipService: ITooltipService;

    // Formatting defaults
    private lineColor = "";
    private lineWidth = 3;
    private lineOpacity = 0.85;
    private arrowColor = "";
    private arrowSize = 10;
    private arrowEveryNPoints = 1;
    private showArrows = true;
    private showOriginDest = true;
    private showWaypoints = true;
    private azureMapsKey: string = "";

    // Zoom state
    private zoomDelta = 0;
    private panX = 0;
    private panY = 0;
    private isPanning = false;
    private panStartX = 0;
    private panStartY = 0;
    private panBaseX = 0;
    private panBaseY = 0;

    // Bookkeeping
    private elTooltip: WeakMap<Element, VisualTooltipDataItem[]> = new WeakMap();
    private selectedRouteId: string | null = null;
    private lastOptions: VisualUpdateOptions | null = null;

    // ─── Constructor ─────────────────────────────────────────────

    constructor(options: VisualConstructorOptions) {
        this.host = options.host;
        this.selectionManager = this.host.createSelectionManager();
        this.tooltipService = this.host.tooltipService;

        // Root container
        this.container = document.createElement("div");
        this.container.style.position = "relative";
        this.container.style.width = "100%";
        this.container.style.height = "100%";
        this.container.style.overflow = "hidden";
        this.container.style.background = "#e8e0d8";
        this.container.style.userSelect = "none";
        options.element.appendChild(this.container);

        // Tile layer
        this.tileLayer = document.createElement("div");
        this.tileLayer.style.position = "absolute";
        this.tileLayer.style.inset = "0";
        this.tileLayer.style.overflow = "hidden";
        this.container.appendChild(this.tileLayer);

        // SVG overlay
        this.svg = document.createElementNS(SVG_NS, "svg");
        this.svg.style.position = "absolute";
        this.svg.style.inset = "0";
        this.svg.style.overflow = "hidden";
        this.container.appendChild(this.svg);

        // Zoom controls
        this.createZoomControls();

        // Click to deselect
        this.svg.addEventListener("click", (e: MouseEvent) => {
            if (e.target === this.svg) {
                this.selectedRouteId = null;
                this.selectionManager.clear();
                this.applySelectionOpacity();
            }
        });

        // Mouse-wheel zoom (toward cursor position)
        this.container.addEventListener("wheel", (e: WheelEvent) => {
            e.preventDefault();
            const rect = this.container.getBoundingClientRect();
            const cursorX = e.clientX - rect.left;
            const cursorY = e.clientY - rect.top;
            const vpCenterX = rect.width / 2;
            const vpCenterY = rect.height / 2;

            const oldZoom = this.zoomDelta;
            this.zoomDelta += (e.deltaY < 0 ? 1 : -1);
            this.zoomDelta = Math.max(-10, Math.min(10, this.zoomDelta));
            const dz = this.zoomDelta - oldZoom;
            if (dz !== 0) {
                // Adjust pan so the point under the cursor stays fixed
                const scale = Math.pow(2, dz);
                const dx = cursorX - vpCenterX;
                const dy = cursorY - vpCenterY;
                this.panX = scale * this.panX - dx * (scale - 1);
                this.panY = scale * this.panY - dy * (scale - 1);
            }
            if (this.lastOptions) this.update(this.lastOptions);
        }, { passive: false });

        // Double-click to zoom in
        this.container.addEventListener("dblclick", (e: MouseEvent) => {
            e.preventDefault();
            const rect = this.container.getBoundingClientRect();
            const cursorX = e.clientX - rect.left;
            const cursorY = e.clientY - rect.top;
            const vpCenterX = rect.width / 2;
            const vpCenterY = rect.height / 2;

            this.zoomDelta = Math.min(10, this.zoomDelta + 1);
            const dx = cursorX - vpCenterX;
            const dy = cursorY - vpCenterY;
            this.panX = 2 * this.panX - dx;
            this.panY = 2 * this.panY - dy;
            if (this.lastOptions) this.update(this.lastOptions);
        });

        // Pan with mouse drag
        this.container.addEventListener("mousedown", (e: MouseEvent) => {
            if (e.button === 0) {
                this.isPanning = true;
                this.panStartX = e.clientX;
                this.panStartY = e.clientY;
                this.panBaseX = this.panX;
                this.panBaseY = this.panY;
                this.container.style.cursor = "grabbing";
            }
        });
        window.addEventListener("mousemove", (e: MouseEvent) => {
            if (!this.isPanning) return;
            this.panX = this.panBaseX + (e.clientX - this.panStartX);
            this.panY = this.panBaseY + (e.clientY - this.panStartY);
            if (this.lastOptions) this.update(this.lastOptions);
        });
        window.addEventListener("mouseup", () => {
            if (this.isPanning) {
                this.isPanning = false;
                this.container.style.cursor = "grab";
            }
        });

        this.container.style.cursor = "grab";
        this.attachTooltipEvents();
    }

    private createZoomControls(): void {
        const wrapper = document.createElement("div");
        wrapper.style.cssText = `
            position: absolute; top: 10px; right: 10px; z-index: 10;
            display: flex; flex-direction: column; gap: 2px;
            box-shadow: 0 1px 4px rgba(0,0,0,0.3); border-radius: 4px;
            overflow: hidden;
        `;

        const makeBtn = (label: string, handler: () => void): HTMLButtonElement => {
            const btn = document.createElement("button");
            btn.textContent = label;
            btn.style.cssText = `
                width: 32px; height: 32px; border: none; background: #fff;
                font-size: 18px; font-family: 'Segoe UI', sans-serif;
                cursor: pointer; color: #333; line-height: 32px;
                padding: 0; outline: none;
            `;
            btn.addEventListener("mouseenter", () => { btn.style.background = "#f0f0f0"; });
            btn.addEventListener("mouseleave", () => { btn.style.background = "#fff"; });
            btn.addEventListener("click", (e) => { e.stopPropagation(); handler(); });
            return btn;
        };

        const zoomIn = makeBtn("+", () => {
            this.zoomDelta = Math.min(10, this.zoomDelta + 1);
            this.panX *= 2;
            this.panY *= 2;
            if (this.lastOptions) this.update(this.lastOptions);
        });
        const zoomOut = makeBtn("−", () => {
            this.zoomDelta = Math.max(-10, this.zoomDelta - 1);
            this.panX /= 2;
            this.panY /= 2;
            if (this.lastOptions) this.update(this.lastOptions);
        });
        const resetBtn = makeBtn("⌂", () => {
            this.zoomDelta = 0;
            this.panX = 0;
            this.panY = 0;
            if (this.lastOptions) this.update(this.lastOptions);
        });

        wrapper.appendChild(zoomIn);
        wrapper.appendChild(zoomOut);
        wrapper.appendChild(resetBtn);
        this.container.appendChild(wrapper);
    }

    // ─── Update ──────────────────────────────────────────────────

    public update(options: VisualUpdateOptions): void {
        this.lastOptions = options;
        this.clearAll();

        const width = options.viewport.width;
        const height = options.viewport.height;
        this.container.style.width = width + "px";
        this.container.style.height = height + "px";
        this.svg.setAttribute("width", String(width));
        this.svg.setAttribute("height", String(height));

        const dataView: DataView | undefined =
            options.dataViews && options.dataViews[0];
        if (
            !dataView ||
            !dataView.table ||
            !dataView.table.rows ||
            dataView.table.rows.length === 0
        ) {
            this.showMessage(
                "Drag fields into Route ID, Latitude, Longitude, and Point Sequence."
            );
            return;
        }

        this.elTooltip = new WeakMap();
        this.parseSettings(dataView);

        const allPoints = this.parseTableData(dataView.table);
        if (allPoints.length === 0) {
            this.showMessage(
                "No valid data rows. Ensure all required fields are bound."
            );
            return;
        }

        // Group → sort → bearings
        const routeMap = new Map<string, RoutePoint[]>();
        for (const p of allPoints) {
            let b = routeMap.get(p.routeId);
            if (!b) {
                b = [];
                routeMap.set(p.routeId, b);
            }
            b.push(p);
        }
        for (const pts of routeMap.values())
            pts.sort((a, b) => a.seq - b.seq);
        for (const pts of routeMap.values()) {
            for (let i = 0; i < pts.length; i++) {
                if (pts[i].bearing == null && i < pts.length - 1)
                    pts[i].bearing = computeBearing(
                        pts[i].lat, pts[i].lon,
                        pts[i + 1].lat, pts[i + 1].lon
                    );
                if (pts[i].bearing == null && i > 0)
                    pts[i].bearing = pts[i - 1].bearing;
            }
        }

        // Bounding box
        let minLat = Infinity, maxLat = -Infinity,
            minLon = Infinity, maxLon = -Infinity;
        for (const pts of routeMap.values())
            for (const p of pts) {
                if (p.lat < minLat) minLat = p.lat;
                if (p.lat > maxLat) maxLat = p.lat;
                if (p.lon < minLon) minLon = p.lon;
                if (p.lon > maxLon) maxLon = p.lon;
            }

        // Tile layout + projection with zoom delta and pan
        const layout = computeTileLayout(
            minLat, maxLat, minLon, maxLon, width, height, 0.35,
            this.zoomDelta, this.panX, this.panY
        );
        for (const pts of routeMap.values())
            for (const p of pts)
                [p.x, p.y] = layout.geoToPixel(p.lon, p.lat);

        // Render tiles
        this.renderTiles(layout, width, height);

        if (!this.azureMapsKey) {
            this.showMessage("Enter your Azure Maps key in Format → Map to show the basemap.");
        }

        // SVG defs
        const defs = document.createElementNS(SVG_NS, "defs");
        this.svg.appendChild(defs);
        this.addShadowFilter(defs);

        // Render routes
        let idx = 0;
        for (const [routeId, pts] of routeMap) {
            const color = this.lineColor || ROUTE_PALETTE[idx % ROUTE_PALETTE.length];
            const aColor = this.arrowColor || color;
            this.renderRoute(routeId, pts, color, aColor, layout.geoToPixel);
            idx++;
        }

        // Legend
        this.renderLegend(routeMap);
        this.renderAttribution();
        this.applySelectionOpacity();
    }

    // ─── Formatting pane ─────────────────────────────────────────

    public enumerateObjectInstances(
        options: EnumerateVisualObjectInstancesOptions
    ): VisualObjectInstanceEnumeration {
        const inst: VisualObjectInstance[] = [];
        switch (options.objectName) {
            case "routeSettings":
                inst.push({
                    objectName: "routeSettings",
                    selector: null,
                    properties: {
                        lineColor: { solid: { color: this.lineColor || "#0078D4" } },
                        lineWidth: this.lineWidth,
                        lineOpacity: this.lineOpacity,
                        showOriginDest: this.showOriginDest,
                        showWaypoints: this.showWaypoints,
                    },
                });
                break;
            case "arrowSettings":
                inst.push({
                    objectName: "arrowSettings",
                    selector: null,
                    properties: {
                        showArrows: this.showArrows,
                        arrowColor: { solid: { color: this.arrowColor || "#0078D4" } },
                        arrowSize: this.arrowSize,
                        arrowEveryNPoints: this.arrowEveryNPoints,
                    },
                });
                break;
            case "mapSettings":
                inst.push({
                    objectName: "mapSettings",
                    selector: null,
                    properties: {
                        azureMapsKey: this.azureMapsKey,
                    },
                });
                break;
        }
        return inst;
    }

    // ─── Settings ────────────────────────────────────────────────

    private parseSettings(dv: DataView): void {
        const objs: any =
            dv.metadata && dv.metadata.objects ? dv.metadata.objects : null;
        if (!objs) return;

        const rs: any = objs["routeSettings"];
        if (rs) {
            if (rs["lineColor"] && rs["lineColor"].solid)
                this.lineColor = rs["lineColor"].solid.color;
            if (rs["lineWidth"] != null)
                this.lineWidth = Math.max(1, Number(rs["lineWidth"]));
            if (rs["lineOpacity"] != null)
                this.lineOpacity = Math.max(0.1, Math.min(1, Number(rs["lineOpacity"])));
            if (rs["showOriginDest"] != null)
                this.showOriginDest = Boolean(rs["showOriginDest"]);
            if (rs["showWaypoints"] != null)
                this.showWaypoints = Boolean(rs["showWaypoints"]);
        }
        const as2: any = objs["arrowSettings"];
        if (as2) {
            if (as2["showArrows"] != null)
                this.showArrows = Boolean(as2["showArrows"]);
            if (as2["arrowColor"] && as2["arrowColor"].solid)
                this.arrowColor = as2["arrowColor"].solid.color;
            if (as2["arrowSize"] != null)
                this.arrowSize = Math.max(4, Number(as2["arrowSize"]));
            if (as2["arrowEveryNPoints"] != null)
                this.arrowEveryNPoints = Math.max(1, Math.round(Number(as2["arrowEveryNPoints"])));
        }
        const ms: any = objs["mapSettings"];
        if (ms) {
            if (ms["azureMapsKey"] != null)
                this.azureMapsKey = String(ms["azureMapsKey"]);
        }
    }

    // ─── Data parsing ────────────────────────────────────────────

    private parseTableData(table: DataViewTable): RoutePoint[] {
        const cols = table.columns;
        let iRoute = -1, iLat = -1, iLon = -1, iSeq = -1, iBearing = -1,
            iCity = -1, iStatus = -1, iTimestamp = -1;
        for (let c = 0; c < cols.length; c++) {
            const roles = cols[c].roles;
            if (!roles) continue;
            if (roles["routeId"]) iRoute = c;
            if (roles["latitude"]) iLat = c;
            if (roles["longitude"]) iLon = c;
            if (roles["sequence"]) iSeq = c;
            if (roles["bearing"]) iBearing = c;
            if (roles["city"]) iCity = c;
            if (roles["status"]) iStatus = c;
            if (roles["timestamp"]) iTimestamp = c;
        }
        if (iRoute < 0 || iLat < 0 || iLon < 0 || iSeq < 0) return [];

        const points: RoutePoint[] = [];
        for (let r = 0; r < table.rows.length; r++) {
            const row = table.rows[r];
            const routeId = String(row[iRoute] != null ? row[iRoute] : "");
            const lat = Number(row[iLat]);
            const lon = Number(row[iLon]);
            const seq = Number(row[iSeq]);
            if (isNaN(lat) || isNaN(lon) || isNaN(seq) || !routeId) continue;

            let bearing: number | undefined;
            if (iBearing >= 0 && row[iBearing] != null) {
                const b = Number(row[iBearing]);
                if (!isNaN(b)) bearing = b;
            }
            const city = iCity >= 0 && row[iCity] != null ? String(row[iCity]) : undefined;
            const status = iStatus >= 0 && row[iStatus] != null ? String(row[iStatus]) : undefined;
            const timestamp = iTimestamp >= 0 && row[iTimestamp] != null ? String(row[iTimestamp]) : undefined;

            const selectionId = this.host
                .createSelectionIdBuilder()
                .withTable(table, r)
                .createSelectionId();
            points.push({
                routeId, lat, lon, seq, bearing,
                city, status, timestamp,
                x: 0, y: 0, selectionId,
            });
        }
        return points;
    }

    // ─── Tile basemap ────────────────────────────────────────────

    private renderTiles(
        layout: ReturnType<typeof computeTileLayout>,
        viewW: number, viewH: number
    ): void {
        for (const tile of layout.tiles) {
            const img = document.createElement("img");
            img.style.position = "absolute";
            img.style.left = tile.screenX + "px";
            img.style.top = tile.screenY + "px";
            img.style.width = TILE_SIZE + "px";
            img.style.height = TILE_SIZE + "px";
            img.crossOrigin = "anonymous";
            img.draggable = false;

            if (this.azureMapsKey) {
                img.src = azureMapsTileUrl(tile.zoom, tile.tileX, tile.tileY, this.azureMapsKey);
            }
            img.onerror = () => {
                img.style.background = "#e8e0d8";
                img.removeAttribute("src");
            };
            this.tileLayer.appendChild(img);
        }
    }

    // ─── Route rendering ─────────────────────────────────────────

    private renderRoute(
        routeId: string,
        points: RoutePoint[],
        color: string,
        arrowCol: string,
        geoToPixel: (lon: number, lat: number) => [number, number]
    ): void {
        if (points.length < 2) return;

        const g = document.createElementNS(SVG_NS, "g");
        g.setAttribute("data-route", routeId);
        g.style.cursor = "pointer";

        const routeSelIds = points.map((p) => p.selectionId);

        this.elTooltip.set(g, [
            { displayName: "Route", value: routeId },
            { displayName: "Points", value: String(points.length) },
            { displayName: "Origin", value: points[0].city || `${points[0].lat.toFixed(4)}, ${points[0].lon.toFixed(4)}` },
            { displayName: "Destination", value: points[points.length - 1].city || `${points[points.length - 1].lat.toFixed(4)}, ${points[points.length - 1].lon.toFixed(4)}` },
        ]);

        // ── Densify + bearing-guided path for more realistic rendering ──
        // densifyRoute() inserts geodesic midpoints between far-apart waypoints,
        // and buildPathD() uses DirectionBearing data to aim Bézier control
        // handles in the actual travel direction. Together these produce curves
        // that visually follow road-like geometry without any external routing API.
        const { path: densePath, origIndexMap } = this.densifyRoute(points, geoToPixel);
        const fullPathD = this.buildPathD(densePath);

        // White outline for contrast (full route — unchanged from before)
        const outline = document.createElementNS(SVG_NS, "path");
        outline.setAttribute("d", fullPathD);
        outline.setAttribute("fill", "none");
        outline.setAttribute("stroke", "rgba(255,255,255,0.85)");
        outline.setAttribute("stroke-width", String(this.lineWidth + 4));
        outline.setAttribute("stroke-linejoin", "round");
        outline.setAttribute("stroke-linecap", "round");
        g.appendChild(outline);

        // ── Route progression: completed (solid) vs remaining (dashed) ──
        // Uses the Status field to determine how far along the shipment is.
        // Completed segments render solid; remaining segments render dashed
        // at reduced opacity. Gives an at-a-glance operational view.
        const activeFront = this.findActiveFront(points);
        const routeComplete = activeFront === points.length - 1;

        if (routeComplete) {
            // Entire route completed — render full solid path (same as before)
            const main = document.createElementNS(SVG_NS, "path");
            main.setAttribute("d", fullPathD);
            main.setAttribute("fill", "none");
            main.setAttribute("stroke", color);
            main.setAttribute("stroke-width", String(this.lineWidth));
            main.setAttribute("stroke-opacity", String(this.lineOpacity));
            main.setAttribute("stroke-linejoin", "round");
            main.setAttribute("stroke-linecap", "round");
            main.setAttribute("filter", "url(#routeShadow)");
            g.appendChild(main);
        } else {
            // Route in progress — split at the active front
            const splitIdx = origIndexMap[activeFront];
            const completedPts = densePath.slice(0, splitIdx + 1);
            const remainingPts = densePath.slice(splitIdx); // overlap by 1 for continuity

            // Completed portion: solid, full opacity
            if (completedPts.length >= 2) {
                const completedEl = document.createElementNS(SVG_NS, "path");
                completedEl.setAttribute("d", this.buildPathD(completedPts));
                completedEl.setAttribute("fill", "none");
                completedEl.setAttribute("stroke", color);
                completedEl.setAttribute("stroke-width", String(this.lineWidth));
                completedEl.setAttribute("stroke-opacity", String(this.lineOpacity));
                completedEl.setAttribute("stroke-linejoin", "round");
                completedEl.setAttribute("stroke-linecap", "round");
                completedEl.setAttribute("filter", "url(#routeShadow)");
                g.appendChild(completedEl);
            }

            // Remaining portion: dashed, reduced opacity
            if (remainingPts.length >= 2) {
                const remainingEl = document.createElementNS(SVG_NS, "path");
                remainingEl.setAttribute("d", this.buildPathD(remainingPts));
                remainingEl.setAttribute("fill", "none");
                remainingEl.setAttribute("stroke", color);
                remainingEl.setAttribute("stroke-width", String(this.lineWidth));
                remainingEl.setAttribute("stroke-opacity", String(this.lineOpacity * 0.4));
                remainingEl.setAttribute("stroke-linejoin", "round");
                remainingEl.setAttribute("stroke-linecap", "round");
                remainingEl.setAttribute("stroke-dasharray", "8 6");
                g.appendChild(remainingEl);
            }

            // Progress marker at the shipment's current position
            this.renderProgressMarker(g, points[activeFront], color);
        }

        // Arrows
        if (this.showArrows) this.renderArrows(g, points, arrowCol);

        // All waypoint markers
        if (this.showWaypoints) {
            for (let i = 0; i < points.length; i++) {
                const p = points[i];
                const isOrigin = i === 0;
                const isDest = i === points.length - 1;

                if ((isOrigin || isDest) && this.showOriginDest) continue; // rendered separately

                this.renderWaypointDot(g, p, color);
            }
        }

        // Origin / destination markers (larger, labeled)
        if (this.showOriginDest && points.length >= 2) {
            this.renderEndpoint(g, points[0], color, "O", "Origin");
            this.renderEndpoint(g, points[points.length - 1], color, "D", "Destination");
        }

        // Invisible hit targets for tooltip on all points
        for (const p of points) {
            const c = document.createElementNS(SVG_NS, "circle");
            c.setAttribute("cx", String(p.x));
            c.setAttribute("cy", String(p.y));
            c.setAttribute("r", "10");
            c.setAttribute("fill", "transparent");
            c.style.pointerEvents = "all";
            g.appendChild(c);
            this.elTooltip.set(c, this.buildPointTooltip(p));
        }

        g.addEventListener("click", (e: MouseEvent) => {
            e.stopPropagation();
            this.selectedRouteId = routeId;
            this.selectionManager.select(routeSelIds, false);
            this.applySelectionOpacity();
        });

        this.svg.appendChild(g);
    }

    /**
     * Build an SVG path `d` attribute through the given points using
     * bearing-guided cubic Bézier curves.
     *
     * HOW IT WORKS:
     * When bearing data is available (from the DirectionBearing field), the
     * outgoing/incoming Bézier control handles are aligned to that bearing.
     * Geographic bearing is converted to screen-space direction:
     *   dx = sin(bearing)   dy = -cos(bearing)   (y-axis points down)
     *
     * This makes each curve segment leave/arrive in the actual travel direction,
    * producing paths that follow road-like geometry rather than uniform
     * mathematical smoothing.
     *
     * When bearing is not available, falls back to Catmull-Rom–style tangent
     * estimation from neighboring point positions.
     *
     * Handle length = max(5px, segment_distance / 3). This scales naturally
     * with zoom level and prevents degenerate handles on very close points.
     *
     * WHY THIS MATTERS FOR REALISM:
     * The previous Catmull-Rom approach used a fixed tension (0.3) based on
     * neighboring positions. It had no concept of travel direction, so routes
     * that curve sharply (e.g. R2 through the Appalachian mountains) looked
     * like gentle arcs instead of directional road-following paths.
     * With bearing-guided handles, the curve "knows" the truck was heading
     * NW at Asheville and WNW at Cookeville, producing a realistic bend.
     *
     * @param pts  PathPoint[] — can be original RoutePoints or densified points
     */
    private buildPathD(pts: PathPoint[]): string {
        if (pts.length < 2) return "";
        if (pts.length === 2) {
            return `M${pts[0].x},${pts[0].y} L${pts[1].x},${pts[1].y}`;
        }

        let d = `M${pts[0].x},${pts[0].y}`;

        for (let i = 0; i < pts.length - 1; i++) {
            const p1 = pts[i];
            const p2 = pts[i + 1];
            const segDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
            const handleLen = Math.max(5, segDist / 3);

            let cp1x: number, cp1y: number;
            let cp2x: number, cp2y: number;

            // ── Outgoing control handle at p1 ──
            // Aim the handle in the bearing direction so the curve leaves p1
            // heading the way the truck is actually traveling.
            if (p1.bearing != null) {
                const rad = p1.bearing * Math.PI / 180;
                cp1x = p1.x + Math.sin(rad) * handleLen;
                cp1y = p1.y - Math.cos(rad) * handleLen;
            } else {
                // Catmull-Rom fallback: tangent from neighboring positions
                const p0 = pts[Math.max(i - 1, 0)];
                cp1x = p1.x + (p2.x - p0.x) * 0.25;
                cp1y = p1.y + (p2.y - p0.y) * 0.25;
            }

            // ── Incoming control handle at p2 ──
            // Curve arrives at p2 heading in p2's bearing direction.
            if (p2.bearing != null) {
                const rad = p2.bearing * Math.PI / 180;
                cp2x = p2.x - Math.sin(rad) * handleLen;
                cp2y = p2.y + Math.cos(rad) * handleLen;
            } else {
                const p3 = pts[Math.min(i + 2, pts.length - 1)];
                cp2x = p2.x - (p3.x - p1.x) * 0.25;
                cp2y = p2.y - (p3.y - p1.y) * 0.25;
            }

            d += ` C${cp1x},${cp1y} ${cp2x},${cp2y} ${p2.x},${p2.y}`;
        }
        return d;
    }

    /**
     * Densify a route by inserting geodesic midpoints between consecutive
     * waypoints that are far apart on screen. This reduces the "crow-flies"
     * appearance by giving the Bézier spline more control points.
     *
     * ZOOM AWARENESS:
     * The threshold is screen-space distance (pixels), so densification
     * automatically adapts to zoom level:
     * - Low zoom:  points are close on screen → no midpoints inserted
     * - High zoom:  points spread apart → midpoints inserted for smoothness
     *
     * BEARING INTERPOLATION:
     * Intermediate points receive circularly-interpolated bearings via
     * interpolateBearing() (handles wrap-around like 350° → 10° correctly).
     * This ensures the Bézier control handles at midpoints aim in a
     * direction consistent with the route's actual heading.
     *
     * RETURNS:
     * - path:         PathPoint[] with original + interpolated points
     * - origIndexMap:  Maps original point index i → its position in path[].
     *                  Used by renderRoute() to split the path at the active
     *                  front for progression rendering.
     *
     * IMPORTANT: Densified points are purely visual — they don't appear in
     * tooltips, selection, or hit-testing. Only original RoutePoints are
     * used for those interactions.
     *
     * @param points        Original projected RoutePoints (x, y already set)
     * @param geoToPixel    Projection function from computeTileLayout()
     * @param maxScreenGap  Max screen gap (px) before inserting midpoints
     */
    private densifyRoute(
        points: RoutePoint[],
        geoToPixel: (lon: number, lat: number) => [number, number],
        maxScreenGap: number = 100
    ): { path: PathPoint[]; origIndexMap: number[] } {
        const path: PathPoint[] = [];
        const origIndexMap: number[] = [];

        for (let i = 0; i < points.length; i++) {
            // Record where this original point sits in the densified array
            origIndexMap[i] = path.length;
            path.push({ x: points[i].x, y: points[i].y, bearing: points[i].bearing });

            // Check if the segment to the NEXT point needs densification
            if (i < points.length - 1) {
                const p1 = points[i];
                const p2 = points[i + 1];
                const screenDist = Math.hypot(p2.x - p1.x, p2.y - p1.y);

                if (screenDist > maxScreenGap) {
                    // Insert evenly-spaced midpoints along the geodesic
                    const numMidpoints = Math.min(4, Math.floor(screenDist / maxScreenGap));
                    for (let m = 1; m <= numMidpoints; m++) {
                        const t = m / (numMidpoints + 1);
                        // Linear interpolation in lat/lon — adequate for <200km segments
                        const midLat = p1.lat + (p2.lat - p1.lat) * t;
                        const midLon = p1.lon + (p2.lon - p1.lon) * t;
                        const [mx, my] = geoToPixel(midLon, midLat);
                        // Circular bearing interpolation (handles 350° → 10° correctly)
                        const midBearing = (p1.bearing != null && p2.bearing != null)
                            ? interpolateBearing(p1.bearing, p2.bearing, t)
                            : (p1.bearing ?? p2.bearing);
                        path.push({ x: mx, y: my, bearing: midBearing });
                    }
                }
            }
        }

        return { path, origIndexMap };
    }

    /**
     * Determine the "active front" of a route — the last point the shipment
     * has actually reached. Used to split the route into completed (solid)
     * and remaining (dashed) portions.
     *
     * LOGIC:
     * 1. If last point status = "Arrived" → entire route complete → last index
     * 2. If no Status data is bound at all → treat as complete → last index
     * 3. Otherwise → last point with "Departed", "In Transit", or "Delayed"
     *
     * Uses the Status field directly rather than parsing Timestamps against
     * the current time, which would require timezone handling.
     *
     * @param points  Sorted RoutePoints with optional status field
     * @returns       Index of the active front (0-based)
     */
    private findActiveFront(points: RoutePoint[]): number {
        const lastS = (points[points.length - 1].status || "").toLowerCase();
        if (lastS === "arrived") return points.length - 1;

        if (!points.some(p => p.status)) return points.length - 1;

        for (let i = points.length - 1; i >= 0; i--) {
            const s = (points[i].status || "").toLowerCase();
            if (s === "departed" || s === "in transit" || s === "delayed") {
                return i;
            }
        }

        return points.length - 1;
    }

    /**
     * Render a prominent "current position" marker at the shipment's active
     * front. Larger than regular waypoint dots with a glowing outer ring.
     * Only rendered when the route is not yet complete (last status ≠ Arrived).
     *
     * @param g      SVG group for this route
     * @param pt     RoutePoint at the active front
     * @param color  Route color for consistent styling
     */
    private renderProgressMarker(g: SVGGElement, pt: RoutePoint, color: string): void {
        // Outer glow ring — draws attention to the current position
        const glow = document.createElementNS(SVG_NS, "circle");
        glow.setAttribute("cx", String(pt.x));
        glow.setAttribute("cy", String(pt.y));
        glow.setAttribute("r", "14");
        glow.setAttribute("fill", "none");
        glow.setAttribute("stroke", color);
        glow.setAttribute("stroke-width", "2");
        glow.setAttribute("stroke-opacity", "0.3");
        g.appendChild(glow);

        // Main marker (white border + colored fill)
        const outer = document.createElementNS(SVG_NS, "circle");
        outer.setAttribute("cx", String(pt.x));
        outer.setAttribute("cy", String(pt.y));
        outer.setAttribute("r", "9");
        outer.setAttribute("fill", "white");
        outer.setAttribute("stroke", color);
        outer.setAttribute("stroke-width", "3");
        g.appendChild(outer);

        const inner = document.createElementNS(SVG_NS, "circle");
        inner.setAttribute("cx", String(pt.x));
        inner.setAttribute("cy", String(pt.y));
        inner.setAttribute("r", "5");
        inner.setAttribute("fill", color);
        g.appendChild(inner);

        // Tooltip for the progress marker
        const items = this.buildPointTooltip(pt);
        items.unshift({ displayName: "Position", value: "Current Location" });
        this.elTooltip.set(outer, items);
        this.elTooltip.set(inner, items);
        this.elTooltip.set(glow, items);
    }

    private renderWaypointDot(g: SVGGElement, pt: RoutePoint, routeColor: string): void {
        const statusColor = pt.status
            ? (STATUS_COLORS[pt.status.toLowerCase()] || STATUS_DEFAULT_COLOR)
            : routeColor;

        // Outer ring (white)
        const outer = document.createElementNS(SVG_NS, "circle");
        outer.setAttribute("cx", String(pt.x));
        outer.setAttribute("cy", String(pt.y));
        outer.setAttribute("r", "6");
        outer.setAttribute("fill", "white");
        outer.setAttribute("stroke", statusColor);
        outer.setAttribute("stroke-width", "2");
        g.appendChild(outer);

        // Inner fill (status color)
        const inner = document.createElementNS(SVG_NS, "circle");
        inner.setAttribute("cx", String(pt.x));
        inner.setAttribute("cy", String(pt.y));
        inner.setAttribute("r", "3.5");
        inner.setAttribute("fill", statusColor);
        g.appendChild(inner);

        const items = this.buildPointTooltip(pt);
        this.elTooltip.set(outer, items);
        this.elTooltip.set(inner, items);
    }

    private renderArrows(
        g: SVGGElement,
        points: RoutePoint[],
        color: string
    ): void {
        const s = this.arrowSize;
        const hw = s * 0.5;
        const triPath = `M${s / 2},0 L${-s / 2},${hw} L${-s / 2},${-hw}Z`;

        for (let i = 0; i < points.length - 1; i++) {
            if (i % this.arrowEveryNPoints !== 0) continue;
            const p1 = points[i];
            const p2 = points[i + 1];
            const mx = (p1.x + p2.x) / 2;
            const my = (p1.y + p2.y) / 2;
            const angle =
                Math.atan2(p2.y - p1.y, p2.x - p1.x) * (180 / Math.PI);

            const arrow = document.createElementNS(SVG_NS, "path");
            arrow.setAttribute("d", triPath);
            arrow.setAttribute("fill", color);
            arrow.setAttribute("fill-opacity", "0.9");
            arrow.setAttribute("stroke", "white");
            arrow.setAttribute("stroke-width", "0.6");
            arrow.setAttribute(
                "transform",
                `translate(${mx},${my}) rotate(${angle})`
            );
            g.appendChild(arrow);
            this.elTooltip.set(arrow, this.buildPointTooltip(p1));
        }
    }

    private renderEndpoint(
        g: SVGGElement,
        pt: RoutePoint,
        color: string,
        label: string,
        typeLabel: string
    ): void {
        const r = 12;
        const statusColor = pt.status
            ? (STATUS_COLORS[pt.status.toLowerCase()] || color)
            : color;

        // White border ring
        const outer = document.createElementNS(SVG_NS, "circle");
        outer.setAttribute("cx", String(pt.x));
        outer.setAttribute("cy", String(pt.y));
        outer.setAttribute("r", String(r));
        outer.setAttribute("fill", "white");
        outer.setAttribute("stroke", statusColor);
        outer.setAttribute("stroke-width", "2.5");
        g.appendChild(outer);

        // Colored fill
        const inner = document.createElementNS(SVG_NS, "circle");
        inner.setAttribute("cx", String(pt.x));
        inner.setAttribute("cy", String(pt.y));
        inner.setAttribute("r", String(r - 3));
        inner.setAttribute("fill", statusColor);
        g.appendChild(inner);

        // Label (O / D)
        const text = document.createElementNS(SVG_NS, "text");
        text.setAttribute("x", String(pt.x));
        text.setAttribute("y", String(pt.y));
        text.setAttribute("text-anchor", "middle");
        text.setAttribute("dominant-baseline", "central");
        text.setAttribute("fill", "white");
        text.setAttribute("font-size", "10");
        text.setAttribute("font-weight", "bold");
        text.setAttribute("font-family", "Segoe UI, sans-serif");
        text.textContent = label;
        g.appendChild(text);

        const items = this.buildPointTooltip(pt);
        items.unshift({ displayName: "Type", value: typeLabel });
        this.elTooltip.set(outer, items);
        this.elTooltip.set(inner, items);
    }

    /**
     * Build a tooltip data-items array for a single route point.
     * Displayed when the user hovers over any waypoint, arrow, or endpoint.
     *
     * Field order is intentional — the most operationally useful fields
     * (Route, City, Status, Timestamp) appear first, with coordinate
     * details below for users who need them.
     *
     * @param p  The RoutePoint to build tooltip items for
     * @returns  Array of VisualTooltipDataItem for Power BI's tooltip service
     */
    private buildPointTooltip(p: RoutePoint): VisualTooltipDataItem[] {
        const items: VisualTooltipDataItem[] = [
            { displayName: "Route", value: p.routeId },
        ];
        if (p.city)
            items.push({ displayName: "City", value: p.city });
        if (p.status)
            items.push({ displayName: "Status", value: p.status });
        if (p.timestamp)
            items.push({ displayName: "Timestamp", value: this.formatTimestamp(p.timestamp) });
        items.push(
            { displayName: "Sequence", value: String(p.seq) },
            { displayName: "Latitude", value: p.lat.toFixed(6) },
            { displayName: "Longitude", value: p.lon.toFixed(6) },
        );
        if (p.bearing != null)
            items.push({ displayName: "Bearing", value: p.bearing.toFixed(1) + "\u00B0" });
        return items;
    }

    /**
     * Normalize a timestamp string into a human-readable format with
     * date, time, and AM/PM indicator.
     *
     * Handles multiple input formats that may come from different data sources:
     * - ISO 8601:      "2026-04-10T08:00:00"   or  "2026-04-10T08:00:00Z"
     * - 24-hour:       "2026-04-10 14:30"       or  "2026-04-10 14:30:00"
     * - US date:       "4/10/2026 2:30 PM"      (already in AM/PM — passed through)
     * - Already AM/PM: "2026-04-10 2:30 PM"     (passed through)
     *
     * Output format: "4/10/2026 2:30 PM" (US locale, 12-hour with AM/PM)
     *
    * WHY THIS EXISTS:
    * Redshift and other databases typically return timestamps in ISO 8601 or
    * 24-hour format. Many business users prefer AM/PM display for operational
    * workflows. This formatter bridges the gap regardless of source format.
     *
     * If parsing fails (unrecognized format), the raw string is returned
     * unchanged — better to show something than nothing.
     *
     * @param raw  The raw timestamp string from the data source
     * @returns    Formatted string like "4/10/2026 2:30 PM"
     */
    private formatTimestamp(raw: string): string {
        // If the string already contains AM or PM, return it as-is
        // (handles "4/10/2026 2:30 PM" format from CSV or pre-formatted sources)
        if (/[AP]M/i.test(raw)) return raw;

        // Try to parse as a Date object (handles ISO 8601, "YYYY-MM-DD HH:MM", etc.)
        const d = new Date(raw.replace(" ", "T")); // "2026-04-10 14:30" → "2026-04-10T14:30"
        if (isNaN(d.getTime())) return raw; // unparseable — return raw string

        // Format as US locale: M/D/YYYY h:mm AM/PM
        const month = d.getMonth() + 1;
        const day = d.getDate();
        const year = d.getFullYear();
        let hours = d.getHours();
        const minutes = d.getMinutes();
        const ampm = hours >= 12 ? "PM" : "AM";
        hours = hours % 12;
        if (hours === 0) hours = 12; // 0 → 12 (midnight/noon)
        const mm = minutes < 10 ? "0" + minutes : String(minutes);
        return `${month}/${day}/${year} ${hours}:${mm} ${ampm}`;
    }

    // ─── Legend ───────────────────────────────────────────────────

    private renderLegend(routeMap: Map<string, RoutePoint[]>): void {
        const legendG = document.createElementNS(SVG_NS, "g");
        const svgH = parseFloat(this.svg.getAttribute("height") || "200");
        let y = svgH - 16;
        const x = 10;

        // Status legend items
        const statuses = [
            { label: "Departed", color: STATUS_COLORS["departed"] },
            { label: "In Transit", color: STATUS_COLORS["in transit"] },
            { label: "Delayed", color: STATUS_COLORS["delayed"] },
            { label: "Arrived", color: STATUS_COLORS["arrived"] },
        ];

        // Background
        const bg = document.createElementNS(SVG_NS, "rect");
        bg.setAttribute("x", String(x - 4));
        bg.setAttribute("y", String(y - statuses.length * 16 - 4));
        bg.setAttribute("width", "110");
        bg.setAttribute("height", String(statuses.length * 16 + 8));
        bg.setAttribute("rx", "4");
        bg.setAttribute("fill", "rgba(255,255,255,0.85)");
        bg.setAttribute("stroke", "#ccc");
        bg.setAttribute("stroke-width", "0.5");
        legendG.appendChild(bg);

        for (let i = statuses.length - 1; i >= 0; i--) {
            const s = statuses[i];
            const dot = document.createElementNS(SVG_NS, "circle");
            dot.setAttribute("cx", String(x + 6));
            dot.setAttribute("cy", String(y - 4));
            dot.setAttribute("r", "4");
            dot.setAttribute("fill", s.color);
            legendG.appendChild(dot);

            const txt = document.createElementNS(SVG_NS, "text");
            txt.setAttribute("x", String(x + 16));
            txt.setAttribute("y", String(y));
            txt.setAttribute("fill", "#333");
            txt.setAttribute("font-size", "10");
            txt.setAttribute("font-family", "Segoe UI, sans-serif");
            txt.textContent = s.label;
            legendG.appendChild(txt);
            y -= 16;
        }

        this.svg.appendChild(legendG);
    }

    // ─── SVG filter ──────────────────────────────────────────────

    private addShadowFilter(defs: SVGDefsElement): void {
        const f = document.createElementNS(SVG_NS, "filter");
        f.setAttribute("id", "routeShadow");
        f.setAttribute("x", "-20%");
        f.setAttribute("y", "-20%");
        f.setAttribute("width", "140%");
        f.setAttribute("height", "140%");

        const drop = document.createElementNS(SVG_NS, "feDropShadow");
        drop.setAttribute("dx", "1");
        drop.setAttribute("dy", "1");
        drop.setAttribute("stdDeviation", "1.5");
        drop.setAttribute("flood-color", "rgba(0,0,0,0.25)");
        f.appendChild(drop);
        defs.appendChild(f);
    }

    // ─── Attribution ─────────────────────────────────────────────

    private renderAttribution(): void {
        const t = document.createElementNS(SVG_NS, "text");
        const svgW = parseFloat(this.svg.getAttribute("width") || "200");
        t.setAttribute("x", String(svgW - 4));
        t.setAttribute("y", String(parseFloat(this.svg.getAttribute("height") || "100") - 4));
        t.setAttribute("text-anchor", "end");
        t.setAttribute("fill", "#555");
        t.setAttribute("font-size", "9");
        t.setAttribute("font-family", "Segoe UI, sans-serif");
        t.setAttribute("opacity", "0.7");
        t.textContent = "\u00A9 Azure Maps";
        this.svg.appendChild(t);
    }

    // ─── Selection ───────────────────────────────────────────────

    private applySelectionOpacity(): void {
        const gs = this.svg.querySelectorAll("g[data-route]");
        for (let i = 0; i < gs.length; i++) {
            const g = gs[i] as SVGGElement;
            const rid = g.getAttribute("data-route");
            g.style.opacity =
                this.selectedRouteId == null
                    ? "1"
                    : rid === this.selectedRouteId
                      ? "1"
                      : "0.2";
        }
    }

    // ─── Tooltips ────────────────────────────────────────────────

    private attachTooltipEvents(): void {
        const resolve = (e: MouseEvent): VisualTooltipDataItem[] | null => {
            let el: Element | null = e.target as Element;
            while (el && el !== this.svg) {
                const d = this.elTooltip.get(el);
                if (d) return d;
                el = el.parentElement;
            }
            return null;
        };

        this.svg.addEventListener("mouseover", (e) => {
            const d = resolve(e);
            if (d && this.tooltipService.enabled())
                this.tooltipService.show({
                    coordinates: [e.clientX, e.clientY],
                    isTouchEvent: false,
                    dataItems: d,
                    identities: [],
                });
        });
        this.svg.addEventListener("mousemove", (e) => {
            const d = resolve(e);
            if (d && this.tooltipService.enabled())
                this.tooltipService.move({
                    coordinates: [e.clientX, e.clientY],
                    isTouchEvent: false,
                    dataItems: d,
                    identities: [],
                });
        });
        this.svg.addEventListener("mouseleave", () => {
            this.tooltipService.hide({
                isTouchEvent: false,
                immediately: true,
            });
        });
    }

    // ─── Helpers ─────────────────────────────────────────────────

    private clearAll(): void {
        while (this.svg.firstChild)
            this.svg.removeChild(this.svg.firstChild);
        while (this.tileLayer.firstChild)
            this.tileLayer.removeChild(this.tileLayer.firstChild);
    }

    private showMessage(msg: string): void {
        const t = document.createElementNS(SVG_NS, "text");
        t.setAttribute("x", "50%");
        t.setAttribute("y", "50%");
        t.setAttribute("text-anchor", "middle");
        t.setAttribute("dominant-baseline", "middle");
        t.setAttribute("fill", "#888");
        t.setAttribute("font-size", "14");
        t.setAttribute("font-family", "Segoe UI, sans-serif");
        t.textContent = msg;
        this.svg.appendChild(t);
    }
}
