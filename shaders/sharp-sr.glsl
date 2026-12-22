// MIT License
// Copyright (c) Rubicon Contributors
//
// Edge-adaptive luma detail reconstruction for live-action upscaling.
// Measures directional gradients across 4 axes to sharpen perpendicular to edges
// while suppressing flat-region noise and clamping strictly against ringing.

//!DESC Edge-Adaptive Luma Detail Reconstruction
//!HOOK LUMA
//!BIND HOOKED

#define STRENGTH 0.55
#define EDGE_SENSITIVITY 18.0
#define NOISE_FLOOR 0.012

vec4 hook() {
    vec4 center = HOOKED_texOff(vec2(0.0, 0.0));
    float tl = HOOKED_texOff(vec2(-1.0, -1.0)).x;
    float tc = HOOKED_texOff(vec2( 0.0, -1.0)).x;
    float tr = HOOKED_texOff(vec2( 1.0, -1.0)).x;
    float ml = HOOKED_texOff(vec2(-1.0,  0.0)).x;
    float mc = center.x;
    float mr = HOOKED_texOff(vec2( 1.0,  0.0)).x;
    float bl = HOOKED_texOff(vec2(-1.0,  1.0)).x;
    float bc = HOOKED_texOff(vec2( 0.0,  1.0)).x;
    float br = HOOKED_texOff(vec2( 1.0,  1.0)).x;

    // Directional contrast along horizontal, vertical, and both diagonal axes.
    float gH  = abs(ml - mr);
    float gV  = abs(tc - bc);
    float gD1 = abs(tl - br);
    float gD2 = abs(tr - bl);

    // Inverse-gradient weights emphasize smooth directions for the local blur
    // estimate so detail is extracted cleanly across edges without stair-stepping.
    float wH  = 1.0 / (1.0 + EDGE_SENSITIVITY * gH  * gH);
    float wV  = 1.0 / (1.0 + EDGE_SENSITIVITY * gV  * gV);
    float wD1 = 0.5 / (1.0 + EDGE_SENSITIVITY * gD1 * gD1);
    float wD2 = 0.5 / (1.0 + EDGE_SENSITIVITY * gD2 * gD2);
    float wSum = wH + wV + wD1 + wD2;

    float avgH  = 0.5 * (ml + mr);
    float avgV  = 0.5 * (tc + bc);
    float avgD1 = 0.5 * (tl + br);
    float avgD2 = 0.5 * (tr + bl);
    float directionalMean = (avgH * wH + avgV * wV + avgD1 * wD1 + avgD2 * wD2) / wSum;

    // High-pass detail relative to edge-aligned local mean.
    float detail = mc - directionalMean;

    // Suppress micro-noise in flat regions and preserve headroom near black/white.
    float mnCross = min(min(min(ml, mr), min(tc, bc)), mc);
    float mxCross = max(max(max(ml, mr), max(tc, bc)), mc);
    float mnAll = min(mnCross, min(min(tl, tr), min(bl, br)));
    float mxAll = max(mxCross, max(max(tl, tr), max(bl, br)));

    float localContrast = mxAll - mnAll;
    float noiseGate = smoothstep(NOISE_FLOOR, NOISE_FLOOR * 4.0, localContrast);
    float headroom = clamp(min(mnAll, 1.0 - mxAll) / max(mxAll, 1e-5), 0.0, 1.0);
    float gain = STRENGTH * noiseGate * (0.35 + 0.65 * sqrt(headroom));

    // Reconstruct luma and clamp strictly to the local 3x3 range to eliminate ringing.
    float outLuma = clamp(mc + detail * gain, mnAll, mxAll);
    return vec4(outLuma, center.yzw);
}
