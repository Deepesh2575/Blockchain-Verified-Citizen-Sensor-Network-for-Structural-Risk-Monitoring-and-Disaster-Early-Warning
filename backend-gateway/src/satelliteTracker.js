/**
 * Orbital TLE NTN Link Simulator.
 * Strictly labelled simulation when SIMULATION=true; never presented as live satellite telemetry.
 */
module.exports.trackSatelliteOverhead = async (lat, lng) => {
    const altitudeKm = 550;
    const distanceMeters = altitudeKm * 1000;
    const latencyMs = Number((((distanceMeters / 299792458) * 1000) * 2).toFixed(2));

    return {
        simulation: true,
        simulator: 'SYNTHETIC_TLE_ORBITAL_SIM',
        success: true,
        satellite: 'STARLINK-3142-SIM',
        coordinates: {
            latitude: Number(lat) || 28.6139,
            longitude: Number(lng) || 77.209,
        },
        latencyMs,
    };
};
