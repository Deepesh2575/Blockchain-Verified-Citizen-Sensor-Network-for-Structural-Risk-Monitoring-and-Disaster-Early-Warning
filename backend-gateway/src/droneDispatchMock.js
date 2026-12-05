/**
 * Simulator Integration Hook (PX4 / Gazebo / AirSim stub).
 * Strictly labelled simulation; never executes real physical drone flights or fabricated vision assessments.
 */
async function dispatchDrone(event) {
    const lat = Number(event?.latitude);
    const lon = Number(event?.longitude);
    const webhookUrl = process.env.PX4_SIM_WEBHOOK_URL || '';

    const mission = {
        simulation: true,
        simulator: 'PX4_GAZEBO_HOOK',
        executedPhysically: false,
        target: {
            latitude: Number.isFinite(lat) ? lat : null,
            longitude: Number.isFinite(lon) ? lon : null,
            geohash: event?.geohash || null,
        },
        eventId: event?.eventId || null,
        dispatchedAt: new Date().toISOString(),
        webhookDelivered: false,
    };

    if (webhookUrl) {
        try {
            const resp = await fetch(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(mission),
            });
            mission.webhookDelivered = resp.ok;
        } catch {
            mission.webhookDelivered = false;
        }
    }

    return mission;
}

module.exports = {
    dispatchDrone,
};
