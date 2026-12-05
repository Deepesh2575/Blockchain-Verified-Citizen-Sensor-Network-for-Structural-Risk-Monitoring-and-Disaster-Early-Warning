const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

/**
 * Encodes latitude/longitude into a standard Base32 geohash string.
 * Precision 6 yields ~1.2 km x 0.6 km cells for privacy-preserving public feeds.
 */
function encodeGeohash(lat, lon, precision = 6) {
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
        throw new Error(`Invalid latitude: ${lat}`);
    }
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
        throw new Error(`Invalid longitude: ${lon}`);
    }
    const clampedPrecision = Math.max(1, Math.min(12, Math.floor(precision)));
    let latMin = -90.0;
    let latMax = 90.0;
    let lonMin = -180.0;
    let lonMax = 180.0;
    let isLon = true;
    let bit = 0;
    let ch = 0;
    let hash = '';

    while (hash.length < clampedPrecision) {
        if (isLon) {
            const mid = (lonMin + lonMax) / 2;
            if (lon >= mid) {
                ch = (ch << 1) | 1;
                lonMin = mid;
            } else {
                ch = ch << 1;
                lonMax = mid;
            }
        } else {
            const mid = (latMin + latMax) / 2;
            if (lat >= mid) {
                ch = (ch << 1) | 1;
                latMin = mid;
            } else {
                ch = ch << 1;
                latMax = mid;
            }
        }
        isLon = !isLon;
        bit += 1;
        if (bit === 5) {
            hash += BASE32[ch];
            bit = 0;
            ch = 0;
        }
    }
    return hash;
}

function decodeGeohashBounds(geohash) {
    if (typeof geohash !== 'string' || geohash.length === 0) {
        throw new Error('Geohash must be a non-empty string');
    }
    let latMin = -90.0;
    let latMax = 90.0;
    let lonMin = -180.0;
    let lonMax = 180.0;
    let isLon = true;

    for (const c of geohash.toLowerCase()) {
        const idx = BASE32.indexOf(c);
        if (idx === -1) {
            throw new Error(`Invalid geohash character: ${c}`);
        }
        for (let bit = 4; bit >= 0; bit--) {
            const bitVal = (idx >> bit) & 1;
            if (isLon) {
                const mid = (lonMin + lonMax) / 2;
                if (bitVal === 1) lonMin = mid;
                else lonMax = mid;
            } else {
                const mid = (latMin + latMax) / 2;
                if (bitVal === 1) latMin = mid;
                else latMax = mid;
            }
            isLon = !isLon;
        }
    }

    return {
        minLat: latMin,
        maxLat: latMax,
        minLon: lonMin,
        maxLon: lonMax,
        lat: (latMin + latMax) / 2,
        lon: (lonMin + lonMax) / 2,
        errorLat: (latMax - latMin) / 2,
        errorLon: (lonMax - lonMin) / 2,
    };
}

function decodeGeohashCenter(geohash) {
    const b = decodeGeohashBounds(geohash);
    return {
        lat: Number(b.lat.toFixed(5)),
        lon: Number(b.lon.toFixed(5)),
        errorLat: b.errorLat,
        errorLon: b.errorLon,
    };
}

function wrapLon(lon) {
    let x = ((lon + 180) % 360 + 360) % 360 - 180;
    if (x === -180 && lon > 0) x = 180;
    return x;
}

function geohashNeighbors(geohash) {
    const b = decodeGeohashBounds(geohash);
    const dLat = b.maxLat - b.minLat;
    const dLon = b.maxLon - b.minLon;
    const precision = geohash.length;
    const set = new Set([geohash.toLowerCase()]);

    for (const dy of [-1, 0, 1]) {
        for (const dx of [-1, 0, 1]) {
            const nLat = Math.max(-89.9999, Math.min(89.9999, b.lat + dy * dLat));
            const nLon = wrapLon(b.lon + dx * dLon);
            set.add(encodeGeohash(nLat, nLon, precision));
        }
    }
    return Array.from(set);
}

function haversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6_371_000;
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function coarsenLocation(lat, lon, precision = 6) {
    const geohash = encodeGeohash(lat, lon, precision);
    const center = decodeGeohashCenter(geohash);
    return {
        geohash,
        coarseLat: center.lat,
        coarseLon: center.lon,
    };
}

module.exports = {
    encodeGeohash,
    decodeGeohashBounds,
    decodeGeohashCenter,
    geohashNeighbors,
    haversineMeters,
    coarsenLocation,
};
