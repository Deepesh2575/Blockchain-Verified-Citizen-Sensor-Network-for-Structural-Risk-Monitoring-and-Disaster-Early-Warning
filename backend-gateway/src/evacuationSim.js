/**
 * Predictive Evacuation Simulator Integration.
 * Strictly labelled as synthetic simulation data when SIMULATION=true.
 */
module.exports.generateEvacuationRoutes = () => {
    const routes = [
        {
            routeId: 'R-Alpha',
            status: 'CLEAR',
            path: [
                [-10, 0, 0],
                [0, 0, -10],
                [15, 0, -15],
            ],
            estimatedTimeSec: 120,
            capacityRemaining: 85,
        },
        {
            routeId: 'R-Beta',
            status: 'BOTTLENECK_WARNING',
            path: [
                [5, 0, 5],
                [10, 0, 15],
                [20, 0, 20],
            ],
            estimatedTimeSec: 340,
            capacityRemaining: 12,
        },
    ];

    return {
        simulation: true,
        simulator: 'SYNTHETIC_CROWD_FLOW_SIM',
        routes,
    };
};
