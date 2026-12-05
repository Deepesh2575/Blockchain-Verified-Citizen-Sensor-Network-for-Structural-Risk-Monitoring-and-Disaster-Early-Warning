pragma circom 2.0.0;

/*
 * Concrete Groth16 Statement for Citizen Structural Risk Network:
 * Proves that a sensor holds secret (deviceSecret, nonce) and measured
 * fixed-point anomaly metric metricBps in [0, 65535] such that:
 *   1. metricBps >= thresholdBps (public threshold, e.g. 7500 bps = 0.75)
 *   2. nullifier === MiMC7_2(deviceSecret, nonce) (replay protection without deviceId exposure)
 *   3. publicCommitment === MiMC7_2(MiMC7_2(deviceSecret, metricBps), nonce)
 */

template Num2Bits(n) {
    signal input in;
    signal output out[n];
    var lc1 = 0;
    var e2 = 1;
    for (var i = 0; i < n; i++) {
        out[i] <-- (in >> i) & 1;
        out[i] * (out[i] - 1) === 0;
        lc1 += out[i] * e2;
        e2 = e2 + e2;
    }
    lc1 === in;
}

template GreaterEqThan16() {
    signal input in[2];
    signal output out;

    component num2Bits = Num2Bits(17);
    num2Bits.in <== in[0] + (1 << 16) - in[1];
    out <== num2Bits.out[16];
}

template MiMC7Round(c) {
    signal input x;
    signal input k;
    signal output out;

    signal t;
    t <== x + k + c;
    signal t2;
    signal t4;
    signal t6;
    t2 <== t * t;
    t4 <== t2 * t2;
    t6 <== t4 * t2;
    out <== t6 * t;
}

template MiMC7_2(rounds) {
    signal input in0;
    signal input in1;
    signal output out;

    component r[rounds];
    signal state[rounds + 1];
    state[0] <== in0;
    for (var i = 0; i < rounds; i++) {
        var c = (i == 0) ? 0 : (i * 1000003 + 42);
        r[i] = MiMC7Round(c);
        r[i].x <== state[i];
        r[i].k <== in1;
        state[i + 1] <== r[i].out;
    }
    out <== state[rounds] + in1;
}

template AnomalyThresholdProof() {
    // Private inputs (held on edge device)
    signal input deviceSecret;
    signal input metricBps;
    signal input nonce;

    // Public inputs (verified on-chain)
    signal input thresholdBps;
    signal input nullifier;
    signal input publicCommitment;

    // Range check metricBps in [0, 65535] and thresholdBps in [0, 65535]
    component rangeMetric = Num2Bits(16);
    rangeMetric.in <== metricBps;

    component rangeThresh = Num2Bits(16);
    rangeThresh.in <== thresholdBps;

    // Threshold enforcement: metricBps >= thresholdBps
    component geq = GreaterEqThan16();
    geq.in[0] <== metricBps;
    geq.in[1] <== thresholdBps;
    geq.out === 1;

    // Nullifier binding (prevents proof replay without revealing deviceSecret)
    component nullHash = MiMC7_2(32);
    nullHash.in0 <== deviceSecret;
    nullHash.in1 <== nonce;
    nullifier === nullHash.out;

    // Reading commitment binding
    component innerHash = MiMC7_2(32);
    innerHash.in0 <== deviceSecret;
    innerHash.in1 <== metricBps;

    component outerHash = MiMC7_2(32);
    outerHash.in0 <== innerHash.out;
    outerHash.in1 <== nonce;
    publicCommitment === outerHash.out;
}

component main {public [thresholdBps, nullifier, publicCommitment]} = AnomalyThresholdProof();
