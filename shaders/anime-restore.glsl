// MIT License
// Copyright (c) Rubicon Contributors
//
// Animation thin-line restoration & clean edge sharpening for 2D / cel content.
// Uses Sobel gradient magnitude to distinguish flat cel regions from ink lines,
// gently cleaning flat fills while tightening blurred dark outlines without halos.

//!DESC Animation Thin-Line Restoration
//!HOOK LUMA
//!BIND HOOKED

#define LINE_STRENGTH 0.42
#define EDGE_SHARPEN 0.35
#define FLAT_DENOISE 0.18
#define FLAT_THRESHOLD 0.035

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

    // Sobel gradient magnitude for edge vs flat cel region classification.
    float gx = (tr + 2.0 * mr + br) - (tl + 2.0 * ml + bl);
    float gy = (bl + 2.0 * bc + br) - (tl + 2.0 * tc + tr);
    float grad = length(vec2(gx, gy)) * 0.25;

    float mnCross = min(min(min(ml, mr), min(tc, bc)), mc);
    float mxCross = max(max(max(ml, mr), max(tc, bc)), mc);
    float mnAll = min(mnCross, min(min(tl, tr), min(bl, br)));
    float mxAll = max(mxCross, max(max(tl, tr), max(bl, br)));

    float crossMean = (ml + mr + tc + bc) * 0.25;
    float boxMean = (tl + tc + tr + ml + mc + mr + bl + bc + br) / 9.0;

    // Flat-region preservation: smooth subtle banding/compression noise inside cel fills.
    float flatMask = 1.0 - smoothstep(FLAT_THRESHOLD * 0.5, FLAT_THRESHOLD * 2.0, grad);
    float cleaned = mix(mc, boxMean, FLAT_DENOISE * flatMask);

    // Edge mask for crisp boundaries and dark ink lines.
    float edgeMask = smoothstep(FLAT_THRESHOLD, FLAT_THRESHOLD * 4.0, grad);

    // Guided dark-line thinning: blurred ink lines sit below local mean with strong gradient;
    // pull dark outline pixels slightly toward the local minimum to restore crisp line weight.
    float darkLine = clamp((crossMean - mc) * 3.0, 0.0, 1.0) * edgeMask;
    float thinned = mix(cleaned, mnCross, LINE_STRENGTH * darkLine);

    // Clean directional edge sharpening with strict anti-ringing clamp.
    float detail = thinned - crossMean;
    float sharpened = thinned + detail * (EDGE_SHARPEN * edgeMask);
    float outLuma = clamp(sharpened, mnAll, mxAll);

    return vec4(outLuma, center.yzw);
}
