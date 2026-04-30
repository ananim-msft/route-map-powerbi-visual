/**
 * Compute the geographic bearing (0-360, 0=north, 90=east) from point 1 to point 2.
 */
export function computeBearing(
    lat1Deg: number,
    lon1Deg: number,
    lat2Deg: number,
    lon2Deg: number
): number {
    const toRad = Math.PI / 180;
    const lat1 = lat1Deg * toRad;
    const lat2 = lat2Deg * toRad;
    const dLon = (lon2Deg - lon1Deg) * toRad;

    const y = Math.sin(dLon) * Math.cos(lat2);
    const x =
        Math.cos(lat1) * Math.sin(lat2) -
        Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);

    const brng = Math.atan2(y, x) * (180 / Math.PI);
    return (brng + 360) % 360;
}

/**
 * Circularly interpolate between two geographic bearings (0–360°).
 * Handles wrap-around correctly (e.g. 350° → 10° gives ~0° at t=0.5,
 * not the naive 180°).
 *
 * Used by the route densification logic to assign intermediate bearing
 * values to interpolated midpoints between waypoints.
 *
 * @param b1  Starting bearing in degrees (0–360)
 * @param b2  Ending bearing in degrees (0–360)
 * @param t   Interpolation factor (0 = b1, 1 = b2)
 * @returns   Interpolated bearing in degrees (0–360)
 */
export function interpolateBearing(b1: number, b2: number, t: number): number {
    let diff = b2 - b1;
    // Shortest-arc adjustment: if the difference is > 180°, go the other way
    if (diff > 180) diff -= 360;
    if (diff < -180) diff += 360;
    return ((b1 + diff * t) % 360 + 360) % 360;
}
