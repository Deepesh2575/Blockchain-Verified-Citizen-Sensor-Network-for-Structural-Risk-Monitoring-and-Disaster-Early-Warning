package com.sih26223.sensing.util

/**
 * Standard Base32 Geohash encoder for privacy-preserving location coarsening (e.g. BLE SOS beacons).
 */
object GeoHash {
    private const val BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"

    fun encode(lat: Double, lon: Double, precision: Int = 6): String {
        val clampedLat = lat.coerceIn(-90.0, 90.0)
        val clampedLon = lon.coerceIn(-180.0, 180.0)
        val p = precision.coerceIn(1, 12)
        var latMin = -90.0
        var latMax = 90.0
        var lonMin = -180.0
        var lonMax = 180.0
        var isLon = true
        var bit = 0
        var ch = 0
        val sb = StringBuilder(p)

        while (sb.length < p) {
            if (isLon) {
                val mid = (lonMin + lonMax) / 2.0
                if (clampedLon >= mid) {
                    ch = (ch shl 1) or 1
                    lonMin = mid
                } else {
                    ch = ch shl 1
                    lonMax = mid
                }
            } else {
                val mid = (latMin + latMax) / 2.0
                if (clampedLat >= mid) {
                    ch = (ch shl 1) or 1
                    latMin = mid
                } else {
                    ch = ch shl 1
                    latMax = mid
                }
            }
            isLon = !isLon
            bit++
            if (bit == 5) {
                sb.append(BASE32[ch])
                bit = 0
                ch = 0
            }
        }
        return sb.toString()
    }
}
