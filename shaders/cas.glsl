// MIT License
// Copyright (c) Rubicon Contributors
//
// Contrast Adaptive Sharpening (CAS) for libplacebo / mpv.
// Based on AMD FidelityFX CAS math: computes local 3x3 luminance headroom and
// applies an adaptive sharpening kernel with zero haloing on high-contrast edges.

//!DESC Contrast Adaptive Sharpening (CAS)
//!HOOK MAIN
//!BIND HOOKED

#define SHARPNESS 0.45

float casLuma(vec3 c) {
    return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec4 hook() {
    // 3x3 neighborhood around current pixel e:
    // a b c
    // d e f
    // g h i
    vec4 center = HOOKED_texOff(vec2(0.0, 0.0));
    vec3 a = HOOKED_texOff(vec2(-1.0, -1.0)).rgb;
    vec3 b = HOOKED_texOff(vec2( 0.0, -1.0)).rgb;
    vec3 c = HOOKED_texOff(vec2( 1.0, -1.0)).rgb;
    vec3 d = HOOKED_texOff(vec2(-1.0,  0.0)).rgb;
    vec3 e = center.rgb;
    vec3 f = HOOKED_texOff(vec2( 1.0,  0.0)).rgb;
    vec3 g = HOOKED_texOff(vec2(-1.0,  1.0)).rgb;
    vec3 h = HOOKED_texOff(vec2( 0.0,  1.0)).rgb;
    vec3 i = HOOKED_texOff(vec2( 1.0,  1.0)).rgb;

    // Soft min and max combining the 5-tap cross with the full 3x3 window.
    vec3 mn = min(min(min(d, e), min(f, b)), h);
    vec3 mn2 = min(mn, min(min(a, c), min(g, i)));
    mn = (mn + mn2) * 0.5;

    vec3 mx = max(max(max(d, e), max(f, b)), h);
    vec3 mx2 = max(mx, max(max(a, c), max(g, i)));
    mx = (mx + mx2) * 0.5;

    // Adaptive sharpening headroom: shrinks near 0 or 1 and across hard edges.
    vec3 rcpMx = 1.0 / max(mx, vec3(1e-5));
    vec3 amp = clamp(min(mn, 1.0 - mx) * rcpMx, 0.0, 1.0);
    amp = sqrt(amp);

    // Filter lobe weight scaled by SHARPNESS in [0, 1].
    float peak = -1.0 / mix(8.0, 5.0, SHARPNESS);
    vec3 w = amp * peak;

    // Normalized 5-tap sharpening kernel.
    vec3 outColor = ((b + d + f + h) * w + e) / (1.0 + 4.0 * w);
    return vec4(clamp(outColor, 0.0, 1.0), center.a);
}
