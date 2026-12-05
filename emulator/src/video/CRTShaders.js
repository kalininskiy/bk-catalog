/**
 * CRTShaders.js - CRT-эффекты отображения (GLSL ES 3.00, WebGL2).
 *
 * (c) 2025-2026 - by Ivan "VDM" Kalininskiy <https://t.me/VanDamM>
 
 */
(function (global) {
    'use strict';

    // Адаптерный вершинный шейдер: та же геометрия квада, что у рендерера БК
    // (aPosition + aTexCoord), ориентация кадра сохраняется.
    // uFlipV = 1 для проходов, читающих результат предыдущего прохода из FBO
    // (запись в FBO переворачивает порядок строк относительно текстуры-источника)
    const VS_SOURCE = `#version 300 es
in vec2 aPosition;
in vec2 aTexCoord;
out vec2 vUv;
uniform float uFlipV;
void main() {
    gl_Position = vec4(aPosition, 0.0, 1.0);
    vUv = vec2(aTexCoord.x, mix(aTexCoord.y, 1.0 - aTexCoord.y, uFlipV));
}`;

    // Каталог эффектов: id -> { nameRu, nameEn, fsSource }
    const EFFECTS = {
        'rf-artifact': {
            nameRu: 'Антенна (RF)',
            nameEn: 'Antenna (RF)',
            fsSource: `#version 300 es
/**
 * Fragment Shader — RF-антенный вход.
 *
 * Симуляция RF-модулятора:
 * узкая полоса пропускания композитного сигнала как dithering Mega Drive на composite.
 *
 * Цепочка сигнала: RGB → YUV → composite = Y + U*sin(ph) + V*cos(ph)
 *   → низкочастотная фильтрация Y (узкая) + демодуляция и фильтрация
 *   цвета C (широкая) → RGB.
 */

precision highp float;

uniform sampler2D uTexture;
uniform vec2 uResolution;

in vec2 vUv;
out vec4 fragColor;

#define PI 3.14159265

// ---- сигнал ----
#define SUBC      0.5      // поднесущая, циклов на текстел источника (0.5 = шахматка → сплошной цвет)
#define PHASE     0.0      // оттенок артефакта; PHASE + PI меняет жёлтый ↔ синий
#define PAL_SWING 0.0      // 0 = стабильный цвет; 1 = полное чередование фазы PAL по строкам
#define SAT       1.5      // усиление цвета
#define GAIN      1.05     // общая яркость

#define SIGMA_Y   1.0      // ширина НЧ-фильтра Y (в текстелах): обязана убить поднесущую
#define SIGMA_C   2.4      // ширина НЧ-фильтра C (в текстелах): шире → сильнее растекание цвета
#define NT        43       // число подвыборок по окну фильтра (нечётное)
#define SUBSTEP   0.3333   // шаг подвыборки в текстелах (NT*SUBSTEP = окно)

// ---- сканлайны (деликатные; артефакт цвета — главная роль) ----
#define SL_DEPTH  0.22     // 0 = выкл
#define SL_WIDTH  0.34

// BT.601 RGB→YUV encode.
float encY(vec3 c) { return dot(c, vec3( 0.29900,  0.58700,  0.11400)); }
float encU(vec3 c) { return dot(c, vec3(-0.14713, -0.28886,  0.43600)); }
float encV(vec3 c) { return dot(c, vec3( 0.61500, -0.51499, -0.10001)); }

void main() {
    vec2 uv = vUv;
    float TW = uResolution.x;
    float TH = uResolution.y;

    float cx   = uv.x * TW;                 // центр в текстелах источника
    float line = floor(uv.y * TH);
    float palP = mod(line, 2.0) * PAL_SWING * PI;   // фаза PAL по чётным строкам

    float mid = float(NT - 1) * 0.5;

    float sumY = 0.0, wY = 0.0;
    float sumU = 0.0, sumV = 0.0, wC = 0.0;

    for (int i = 0; i < NT; i++) {
        float d  = (float(i) - mid) * SUBSTEP;   // смещение от центра, текстелы
        float sx = cx + d;

        vec3 rgb = texture(uTexture, vec2(sx / TW, uv.y)).rgb;
        float Y = encY(rgb);
        float U = encU(rgb);
        float V = encV(rgb);

        float ph = 2.0 * PI * SUBC * sx + PHASE + palP;
        float cs = sin(ph);
        float cc = cos(ph);
        float comp = Y + U * cs + V * cc;         // композитный сигнал

        float gY = exp(-d * d / (2.0 * SIGMA_Y * SIGMA_Y));
        float gC = exp(-d * d / (2.0 * SIGMA_C * SIGMA_C));

        sumY += comp * gY;          wY += gY;      // Y = НЧ(composite)
        sumU += comp * cs * gC;                    // демодуляция U
        sumV += comp * cc * gC;     wC += gC;      // демодуляция V
    }

    float Yo = sumY / wY;
    float Uo = 2.0 * SAT * sumU / wC;
    float Vo = 2.0 * SAT * sumV / wC;

    // YUV → RGB decode.
    vec3 col;
    col.r = Yo + 1.13983 * Vo;
    col.g = Yo - 0.39465 * Uo - 0.58060 * Vo;
    col.b = Yo + 2.03211 * Uo;

    // деликатные сканлайны
    float f    = fract(uv.y * TH) - 0.5;
    float scan = mix(1.0, exp(-f * f / (2.0 * SL_WIDTH * SL_WIDTH)), SL_DEPTH);

    col = clamp(col * GAIN * scan, 0.0, 1.0);
    fragColor = vec4(col, 1.0);
}`,
        },
        'composite-crt': {
            nameRu: 'Composite-видео',
            nameEn: 'Composite video',
            fsSource: `#version 300 es
/**
 * Fragment Shader — Composite-видео (бытовой телевизор).
 *
 * Мягкое горизонтальное растекание сигнала, лёгкое RGB-разделение
 * (RF-фриджинг), кривизна экрана, виньетка, деликатная маска и сканлайны.
 * Образ «consumer CRT», а не резкого студийного монитора.
 *
 * Плоская геометрия покрыта uniform uCurvature:
 * 1.0 — кривизна экрана, 0.0 — плоский.
 */

precision highp float;

uniform sampler2D uTexture;
uniform vec2 uResolution;
uniform float uCurvature;   // множитель кривизны экрана (1.0 — оригинал, 0.0 — плоский)

in vec2 vUv;
out vec4 fragColor;

// ---- tunables ----
#define GAMMA_IN    2.4
#define GAMMA_OUT   2.2
#define BRIGHT      1.05    // не даёт белым уходить в клиппинг
#define WARM        vec3(1.03, 1.00, 0.95)  // лёгкий тёплый оттенок люминофора

#define WARPX       0.028   // кривизна экрана (бочка), горизонталь
#define WARPY       0.038   // кривизна экрана, вертикаль

#define BLUR_STEP   0.55    // шаг растекания по горизонтали (в текстелах источника)
#define CHROMA      0.35    // разделение R/B по горизонтали (RF-фриджинг), текстелы

#define BEAM_MIN    0.70    // более широкие мягкие сканлайны, чем у PVM
#define BEAM_BLOOM  0.30    // ограниченный bloom
#define BEAM_SHARP  2.6

#define MASK_W      2.0     // ширина субпикселя маски в экранных пикселях
#define MASK_DARK   0.90    // деликатная маска (бытовые телевизоры её едва видят)
#define MASK_LIGHT  1.06

#define VIG_STR     16.0    // сила виньетки
#define VIG_PWR     0.18    // мягкость виньетки

vec3 toLin(vec3 c)  { return pow(c, vec3(GAMMA_IN)); }
vec3 toDisp(vec3 c) { return pow(clamp(c, 0.0, 1.0), vec3(1.0 / GAMMA_OUT)); }
float lum(vec3 c)   { return dot(c, vec3(0.299, 0.587, 0.114)); }

// Бочкообразное искажение вокруг центра экрана.
vec2 warp(vec2 uv) {
    uv = uv * 2.0 - 1.0;
    uv *= vec2(1.0 + (uv.y * uv.y) * WARPX * uCurvature,
               1.0 + (uv.x * uv.x) * WARPY * uCurvature);
    return uv * 0.5 + 0.5;
}

// Пятиотсчётное горизонтальное гауссово растекание на фиксированной строке.
vec3 blurRow(float cx, float y) {
    vec3 s = vec3(0.0);
    float sum = 0.0;
    for (int k = -2; k <= 2; k++) {
        float off = float(k) * BLUR_STEP / uResolution.x;
        float w = exp(-float(k * k) * 0.5);
        s += w * toLin(texture(uTexture, vec2(cx + off, y)).rgb);
        sum += w;
    }
    return s / sum;
}

// Композитная выборка: размытие каждого канала с разведением R/B.
vec3 sampleC(float cx, float y) {
    float dx = CHROMA / uResolution.x;
    vec3 r = blurRow(cx - dx, y);
    vec3 g = blurRow(cx,      y);
    vec3 b = blurRow(cx + dx, y);
    return vec3(r.r, g.g, b.b);
}

float beam(float dist, float l) {
    float w = BEAM_MIN + BEAM_BLOOM * l;
    float x = dist / w;
    return exp(-BEAM_SHARP * x * x);
}

vec3 mask(float fx) {
    float i = mod(floor(fx / MASK_W), 3.0);
    vec3 m = vec3(MASK_DARK);
    if      (i < 1.0) m.r = MASK_LIGHT;
    else if (i < 2.0) m.g = MASK_LIGHT;
    else              m.b = MASK_LIGHT;
    return m;
}

// Виньетка uv*(1-uv): затемняет и скругляет углы.
float vignette(vec2 uv) {
    vec2 v = uv * (1.0 - uv);
    return clamp(pow(v.x * v.y * VIG_STR, VIG_PWR), 0.0, 1.0);
}

void main() {
    vec2 inPic = clamp(vUv, 0.0, 1.0);
    vec2 uv = warp(inPic) + (vUv - inPic);

    float yp  = uv.y * uResolution.y - 0.5;
    float row = floor(yp);
    float fy  = yp - row;
    float y0  = (row + 0.5) / uResolution.y;
    float y1  = (row + 1.5) / uResolution.y;

    vec3 c0 = sampleC(uv.x, y0);
    vec3 c1 = sampleC(uv.x, y1);
    vec3 col = c0 * beam(fy, lum(c0)) + c1 * beam(1.0 - fy, lum(c1));

    col *= mask(gl_FragCoord.x);
    col *= WARM * BRIGHT;
    col *= vignette(uv);

    fragColor = vec4(toDisp(col), 1.0);
}`,
        },
        'pvm-sharp': {
            nameRu: 'Sony PVM / Black Trinitron',
            nameEn: 'Sony PVM / Black Trinitron',
            fsSource: `#version 300 es
/**
 * Fragment Shader — монитор PVM (вещательный монитор).
 *
 * Резкий RGB-вход, тонкая апертурная решётка
 * в стиле Trinitron (вертикальные полосы), плотные яркие сканлайны с
 * мягким bloom по светлым участкам, плоская геометрия. Приблизительно
 * PVM-20xx: нейтральные цвета, высокая резкость, видимая решётка.
 */

precision highp float;

uniform sampler2D uTexture;
uniform vec2 uResolution;

in vec2 vUv;
out vec4 fragColor;

// ---- tunables ----
#define GAMMA_IN    2.4     // гамма CRT-сигнала-источника
#define GAMMA_OUT   2.2     // гамма дисплея
#define BRIGHT      1.15    // общий gain (компенсирует затемнение сканлайнов/маски)

#define SHARP       0.20    // резкость по горизонтали: 1.0=линейно, →0=nearest
#define BEAM_MIN    0.62    // полуширина луча сканлайнов (в строках источника)
#define BEAM_BLOOM  0.55    // прибавка к ширине луча от яркости пикселя (bloom)
#define BEAM_SHARP  3.0     // крутизна спадания гауссианы луча

#define MASK_W      1.0     // ширина субпикселя апертурной решётки, экранные пиксели
#define MASK_DARK   0.60    // яркость двух «выключенных» каналов субпикселя
#define MASK_LIGHT  1.30    // яркость «включённого» канала субпикселя

vec3 toLin(vec3 c)  { return pow(c, vec3(GAMMA_IN)); }
vec3 toDisp(vec3 c) { return pow(clamp(c, 0.0, 1.0), vec3(1.0 / GAMMA_OUT)); }
float lum(vec3 c)   { return dot(c, vec3(0.299, 0.587, 0.114)); }

// Резко-билинейная горизонтальная реконструкция: линейный наклон регулируемой
// крутизны через один текстел — чёткие пиксели без жёстких границ nearest.
vec3 sampleH(float cx, float y) {
    float xt = cx * uResolution.x - 0.5;
    float xi = floor(xt);
    float xf = xt - xi;
    float t  = clamp((xf - 0.5) / SHARP + 0.5, 0.0, 1.0);
    vec3 a = toLin(texture(uTexture, vec2((xi + 0.5) / uResolution.x, y)).rgb);
    vec3 b = toLin(texture(uTexture, vec2((xi + 1.5) / uResolution.x, y)).rgb);
    return mix(a, b, t);
}

// Гауссов луч сканлайнов; ширина растёт с яркостью (bloom светлых строк).
float beam(float dist, float l) {
    float w = BEAM_MIN + BEAM_BLOOM * l;
    float x = dist / w;
    return exp(-BEAM_SHARP * x * x);
}

// Вертикальная RGB апертурная решётка (полосы Trinitron).
vec3 mask(float fx) {
    float i = mod(floor(fx / MASK_W), 3.0);
    vec3 m = vec3(MASK_DARK);
    if      (i < 1.0) m.r = MASK_LIGHT;
    else if (i < 2.0) m.g = MASK_LIGHT;
    else              m.b = MASK_LIGHT;
    return m;
}

void main() {
    vec2 uv = vUv;

    // две ближайшие строки источника и расстояние луча до каждой
    float yp   = uv.y * uResolution.y - 0.5;
    float row  = floor(yp);
    float fy   = yp - row;
    float y0   = (row + 0.5) / uResolution.y;
    float y1   = (row + 1.5) / uResolution.y;

    vec3 c0 = sampleH(uv.x, y0);
    vec3 c1 = sampleH(uv.x, y1);
    vec3 col = c0 * beam(fy, lum(c0)) + c1 * beam(1.0 - fy, lum(c1));

    col *= mask(gl_FragCoord.x);
    col *= BRIGHT;

    fragColor = vec4(toDisp(col), 1.0);
}`,
        },
        'monitor-1084': {
            nameRu: 'Электроника ВТЦ',
            nameEn: 'Elektronika VTs',
            fsSource: `#version 300 es
/**
 * Fragment Shader — несовершенный цветной монитор.
 *
 * Резкий RGB-сигнал (чётче composite, мягче PVM), классическая триадная
 * теневая маска со смещением строк (dot pitch, не вертикальные полосы),
 * умеренные сканлайны, лёгкая кривизна, слегка тёплая трубка.
 *
 * Плоская геометрия покрыта uniform uCurvature:
 * 1.0 — кривизна экрана, 0.0 — плоский.
 */

precision highp float;

uniform sampler2D uTexture;
uniform vec2 uResolution;
uniform float uCurvature;   // множитель кривизны экрана (1.0 — оригинал, 0.0 — плоский)

in vec2 vUv;
out vec4 fragColor;

// ---- tunables ----
#define GAMMA_IN    2.4
#define GAMMA_OUT   2.2
#define BRIGHT      1.08    // не даёт белым уходить в клиппинг
#define WARM        vec3(1.02, 1.00, 0.97)

#define WARPX       0.020
#define WARPY       0.026

#define SHARP       0.40    // умеренно мягкий RGB (между PVM и composite)
#define BEAM_MIN    0.68
#define BEAM_BLOOM  0.30    // ограниченный bloom
#define BEAM_SHARP  2.8

#define MASK_W      2.0     // размер ячейки маски в экранных пикселях
#define MASK_DARK   0.80
#define MASK_LIGHT  1.12

vec3 toLin(vec3 c)  { return pow(c, vec3(GAMMA_IN)); }
vec3 toDisp(vec3 c) { return pow(clamp(c, 0.0, 1.0), vec3(1.0 / GAMMA_OUT)); }
float lum(vec3 c)   { return dot(c, vec3(0.299, 0.587, 0.114)); }

// Бочкообразное искажение вокруг центра экрана.
vec2 warp(vec2 uv) {
    uv = uv * 2.0 - 1.0;
    uv *= vec2(1.0 + (uv.y * uv.y) * WARPX * uCurvature,
               1.0 + (uv.x * uv.x) * WARPY * uCurvature);
    return uv * 0.5 + 0.5;
}

// Резко-билинейная горизонтальная реконструкция с регулируемой крутизной.
vec3 sampleH(float cx, float y) {
    float xt = cx * uResolution.x - 0.5;
    float xi = floor(xt);
    float xf = xt - xi;
    float t  = clamp((xf - 0.5) / SHARP + 0.5, 0.0, 1.0);
    vec3 a = toLin(texture(uTexture, vec2((xi + 0.5) / uResolution.x, y)).rgb);
    vec3 b = toLin(texture(uTexture, vec2((xi + 1.5) / uResolution.x, y)).rgb);
    return mix(a, b, t);
}

float beam(float dist, float l) {
    float w = BEAM_MIN + BEAM_BLOOM * l;
    float x = dist / w;
    return exp(-BEAM_SHARP * x * x);
}

// Триадная теневая маска: RGB-точки, каждый второй сдвинут на 1.5 субпикселя.
vec3 mask(vec2 fc) {
    vec2 cell = floor(fc / MASK_W);
    float stagger = mod(cell.y, 2.0) * 1.5;
    float i = mod(cell.x + stagger, 3.0);
    vec3 m = vec3(MASK_DARK);
    if      (i < 1.0) m.r = MASK_LIGHT;
    else if (i < 2.0) m.g = MASK_LIGHT;
    else              m.b = MASK_LIGHT;
    return m;
}

void main() {
    vec2 inPic = clamp(vUv, 0.0, 1.0);
    vec2 uv = warp(inPic) + (vUv - inPic);

    float yp  = uv.y * uResolution.y - 0.5;
    float row = floor(yp);
    float fy  = yp - row;
    float y0  = (row + 0.5) / uResolution.y;
    float y1  = (row + 1.5) / uResolution.y;

    vec3 c0 = sampleH(uv.x, y0);
    vec3 c1 = sampleH(uv.x, y1);
    vec3 col = c0 * beam(fy, lum(c0)) + c1 * beam(1.0 - fy, lum(c1));

    col *= mask(gl_FragCoord.xy);
    col *= WARM * BRIGHT;

    fragColor = vec4(toDisp(col), 1.0);
}`,
        },
        'tvline': {
            nameRu: 'TV-строки',
            nameEn: 'TV lines',
            fsSource: `#version 300 es
/**
 * Fragment Shader — TV-строки (cgwg CRT).
 *
 * Классический CRT-шейдер cgwg, Themaister, DOLLS
 * Варианты curve/nocurve покрыты uniform'ами.
 *
 * Классический CRT-шейдер: Ланцош-ресемплинг по строкам, гауссов
 * профиль луча с 3x oversampling, точечная маска (dot mask), кривизна
 * экрана и скругление углов. Vertex-стадия оригинала (предвычисление
 * stretch/sinangle/cosangle) перенесена во фрагментный шейдер как
 * константы — все параметры постоянны.
 *
 * Варианты покрыты uniform'ами:
 *   nocurve-light (по умолчанию): uCurvature=0, uCornerSize через uCurvature
 *   curve-light:                  uCurvature=1, uBeamScale=1.8, uBeamSoft=0.7,
 *                                 uOvAdd=1.0, uOvSub=2.0
 */

precision highp float;

uniform sampler2D uTexture;
uniform vec2 uResolution;
uniform vec2 uSourceSize;

uniform float uCurvature;   // 0 — плоский экран, 1 — кривизна
uniform float uBeamScale;   // масштаб пика профиля луча (1.4 light / 1.8 curve)
uniform float uBeamSoft;    // мягкость профиля (0.5 light / 0.7 curve)
uniform float uOvAdd;       // oversampling: смещение + (1.4/3.0 light / 1.0/3.0 curve)
uniform float uOvSub;       // oversampling: смещение − (1.6/3.0 light / 2.0/3.0 curve)

in vec2 vUv;
out vec4 fragColor;

#define FIX(c) max(abs(c), 1e-5)
#define PI 3.141592653589

// ---- параметры CRT (константы vertex-стадии оригинала) ----
#define CRT_GAMMA 2.4          // гамма эмулируемого CRT
#define MONITOR_GAMMA 2.2      // гамма монитора отображения
#define OVERSCAN vec2(1.00, 1.00)
#define ASPECT vec2(1.0, 0.75)
#define DIST 6.0               // расстояние от зрителя до монитора (условных единиц)
#define CURV_RADIUS 1.5        // радиус кривизны
#define CORNER_SMOOTH 1000.0

// Углы скругления: 0.001 (nocurve) .. 0.03 (curve).
float cornerSizeOf(float curv) {
    return mix(0.001, 0.03, curv);
}

// sin/cos угла наклона (0, 0.01) — вычисляются один раз за кадр.
vec2 gSinAngle;
vec2 gCosAngle;

float intersect(vec2 xy)
{
    float A = dot(xy,xy)+DIST*DIST;
    float B = 2.0*(CURV_RADIUS*(dot(xy,gSinAngle)-DIST*gCosAngle.x*gCosAngle.y)-DIST*DIST);
    float C = DIST*DIST + 2.0*CURV_RADIUS*DIST*gCosAngle.x*gCosAngle.y;
    return (-B-sqrt(B*B-4.0*A*C))/(2.0*A);
}

vec2 bkwtrans(vec2 xy)
{
    float c = intersect(xy);
    vec2 point = vec2(c)*xy;
    point -= vec2(-CURV_RADIUS)*gSinAngle;
    point /= vec2(CURV_RADIUS);
    vec2 tang = gSinAngle/gCosAngle;
    vec2 poc = point/gCosAngle;
    float A = dot(tang,tang)+1.0;
    float B = -2.0*dot(poc,tang);
    float C = dot(poc,poc)-1.0;
    float a = (-B+sqrt(B*B-4.0*A*C))/(2.0*A);
    vec2 uv = (point-a*gSinAngle)/gCosAngle;
    float r = FIX(CURV_RADIUS*acos(a));
    return uv*r/sin(r/CURV_RADIUS);
}

vec2 fwtrans(vec2 uv)
{
    float r = FIX(sqrt(dot(uv,uv)));
    uv *= sin(r/CURV_RADIUS)/r;
    float x = 1.0-cos(r/CURV_RADIUS);
    float D = DIST/CURV_RADIUS + x*gCosAngle.x*gCosAngle.y+dot(uv,gSinAngle);
    return DIST*(uv*gCosAngle-x*gSinAngle)/D;
}

vec3 maxscale()
{
    vec2 c = bkwtrans(-CURV_RADIUS * gSinAngle / (1.0 + CURV_RADIUS/DIST*gCosAngle.x*gCosAngle.y));
    vec2 a = vec2(0.5,0.5)*ASPECT;
    vec2 lo = vec2(fwtrans(vec2(-a.x,c.y)).x,
                 fwtrans(vec2(c.x,-a.y)).y)/ASPECT;
    vec2 hi = vec2(fwtrans(vec2(+a.x,c.y)).x,
                 fwtrans(vec2(c.x,+a.y)).y)/ASPECT;
    return vec3((hi+lo)*ASPECT*0.5,max(hi.x-lo.x,hi.y-lo.y));
}

vec2 transform(vec2 coord)
{
    // Оригинал масштабировал coord на rubyTextureSize/rubyInputSize — в CrtShaderTube
    // источник и цель одного размера, коэффициент равен 1.
    vec3 stretch = maxscale();
    coord = (coord-vec2(0.5))*ASPECT*stretch.z+stretch.xy;
    return (bkwtrans(coord)/OVERSCAN/ASPECT+vec2(0.5));
}

float corner(vec2 coord)
{
    coord = (coord - vec2(0.5)) * OVERSCAN + vec2(0.5);
    coord = min(coord, vec2(1.0)-coord) * ASPECT;
    vec2 cdist = vec2(cornerSizeOf(uCurvature));
    coord = (cdist - min(coord,cdist));
    float dist = sqrt(dot(coord,coord));
    return clamp((cdist.x-dist)*CORNER_SMOOTH,0.0, 1.0);
}

// Влияние сканлайна на текущий пиксель.
vec4 scanlineWeights(float distance, vec4 color)
{
    vec4 wid = 3.0 + 2.0 * pow(color, vec4(4.0));
    vec4 weights = vec4(distance / 0.3);
    return uBeamScale * exp(-pow(weights * inversesqrt(uBeamSoft * wid), wid)) / (0.6 + 0.2 * wid);
}

void main()
{
    gSinAngle = sin(vec2(0.0, 0.01));
    gCosAngle = cos(vec2(0.0, 0.01));

    vec2 xy = (uCurvature > 0.5) ? transform(vUv) : vUv;
    float cval = corner(xy);

    // Отношение пикселей к текстелам источника.
    vec2 ratio_scale = xy * uSourceSize - vec2(0.5);
    float flt_w = fwidth(ratio_scale.y);
    vec2 uv_ratio = fract(ratio_scale);

    // Привязка к центру текстела источника.
    xy = (floor(ratio_scale) + vec2(0.5)) / uSourceSize;

    // Ядро Ланцоша-2: коэффициенты влияния соседних текстелов.
    vec4 coeffs = PI * vec4(1.0 + uv_ratio.x, uv_ratio.x, 1.0 - uv_ratio.x, 2.0 - uv_ratio.x);
    coeffs = FIX(coeffs);
    coeffs = 2.0 * sin(coeffs) * sin(coeffs / 2.0) / (coeffs * coeffs);
    coeffs /= dot(coeffs, vec4(1.0));

    vec2 one = 1.0 / uSourceSize;

    // Цвет текущей и следующей строк на позиции пикселя.
    vec4 col  = clamp(mat4(
        vec4(pow(texture(uTexture, xy + vec2(-one.x, 0.0)).rgb, vec3(CRT_GAMMA)), 1.0),
        vec4(pow(texture(uTexture, xy).rgb, vec3(CRT_GAMMA)), 1.0),
        vec4(pow(texture(uTexture, xy + vec2(one.x, 0.0)).rgb, vec3(CRT_GAMMA)), 1.0),
        vec4(pow(texture(uTexture, xy + vec2(2.0 * one.x, 0.0)).rgb, vec3(CRT_GAMMA)), 1.0)) * coeffs,
        0.0, 1.0);
    vec4 col2 = clamp(mat4(
        vec4(pow(texture(uTexture, xy + vec2(-one.x, one.y)).rgb, vec3(CRT_GAMMA)), 1.0),
        vec4(pow(texture(uTexture, xy + vec2(0.0, one.y)).rgb, vec3(CRT_GAMMA)), 1.0),
        vec4(pow(texture(uTexture, xy + one).rgb, vec3(CRT_GAMMA)), 1.0),
        vec4(pow(texture(uTexture, xy + vec2(2.0 * one.x, one.y)).rgb, vec3(CRT_GAMMA)), 1.0)) * coeffs,
        0.0, 1.0);

    // Влияние текущей и следующей сканлайнов.
    vec4 weights  = scanlineWeights(uv_ratio.y, col);
    vec4 weights2 = scanlineWeights(1.0 - uv_ratio.y, col2);

    // 3x oversampling профиля луча.
    uv_ratio.y = uv_ratio.y + uOvAdd / 3.0 * flt_w;
    weights = (weights + scanlineWeights(uv_ratio.y, col)) / 3.0;
    weights2 = (weights2 + scanlineWeights(abs(1.0 - uv_ratio.y), col2)) / 3.0;
    uv_ratio.y = uv_ratio.y - uOvSub / 3.0 * flt_w;
    weights = weights + scanlineWeights(abs(uv_ratio.y), col) / 3.0;
    weights2 = weights2 + scanlineWeights(abs(1.0 - uv_ratio.y), col2) / 3.0;

    vec3 mul_res  = (col * weights + col2 * weights2).rgb * vec3(cval);

    // Эмуляция точечной маски: пиксели чередуются зелёным и пурпурным.
    vec3 dotMaskWeights = mix(
        vec3(1.1, 0.7, 1.1),
        vec3(0.7, 1.1, 0.7),
        floor(mod(gl_FragCoord.x, 2.0))
    );
    mul_res *= dotMaskWeights;

    // Гамма отображения.
    mul_res = pow(mul_res, vec3(1.0 / MONITOR_GAMMA));

    fragColor = vec4(mul_res, 1.0);
}`,
        },
        'crt-lottes': {
            nameRu: 'Маска кинескопа',
            nameEn: 'CRT mask',
            fsSource: `#version 300 es
/**
 * Fragment Shader — CRT-маска в стиле Lottes.
 *
 * Консолидация 12 вариантов маска-семейки (grille, grille2, tridot,
 * widetridot × crisp/light × curve/nocurve) в один параметризованный
 * шейдер. База — шейдер Timothy Lottes (public domain). Все 12 вариантов
 * покрыты uniform-параметрами; значения по умолчанию — tridot-nocurve-crisp.
 *
 * Пресеты (uMaskType / crisp-light tuning):
 *   tridot      uMaskType=5 (VGA #2)
 *   grille      uMaskType=2 (Aperture grille)
 *   grille2     uMaskType=3 (stretched VGA)
 *   widetridot  uMaskType=1 (TV-style)
 *   crisp: uHardScan=-35, uHardPix=-15, uMaskDark=0.6, uMaskLight=1.7,
 *          uHardBloomPix=-3.2, uHardBloomScan=-6.0, uShape=2.7, uBrightBoost=0.9
 *   light: uHardScan=-22, uHardPix=-7,  uMaskDark=0.7, uMaskLight=1.3,
 *          uHardBloomPix=-0.2, uHardBloomScan=-3.0, uShape=3.1, uBrightBoost=0.9
 *   curve: uCurvature=1.0 (warpX/warpY≈0.025); nocurve: uCurvature=0.0
 */

precision highp float;

uniform sampler2D uTexture;
uniform vec2 uResolution;

// ---- параметры (uniform вместо #definex 12 вариантов) ----
uniform float uMaskType;       // 0 — выкл; 1 — TV-style; 2 — Aperture grille; 3 — stretched VGA; 4 — VGA; 5 — VGA #2
uniform float uHardScan;       // уменьшение для различимости сканлайнов
uniform float uHardPix;        // уменьшение для различимости отдельных пикселей
uniform float uMaskDark;       // >1 усиливает, <1 ослабляет чужие цветовые каналы
uniform float uMaskLight;      // >1 усиливает, <1 ослабляет свой цветовой канал
uniform float uBrightBoost;    // общий gain
uniform float uHardBloomPix;   // мягкость горизонтального bloom
uniform float uHardBloomScan;  // мягкость вертикального bloom
uniform float uBloomAmount;    // сила bloom
uniform float uShape;          // форма ядра фильтра
uniform float uCurvature;      // множитель кривизны экрана (1.0 — curve, 0.0 — nocurve)

in vec2 vUv;
out vec4 fragColor;

// Базовые значения кривизны экрана (curve-варианты маски).
#define WARP_X 0.025
#define WARP_Y 0.025

float ToLinear1(float c)
{
    return (c <= 0.04045) ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4);
}

vec3 ToLinear(vec3 c)
{
    return vec3(ToLinear1(c.r), ToLinear1(c.g), ToLinear1(c.b));
}

// Linear to sRGB.
float ToSrgb1(float c)
{
    return (c < 0.0031308 ? c * 12.92 : 1.055 * pow(c, 0.41666) - 0.055);
}

vec3 ToSrgb(vec3 c)
{
    return vec3(ToSrgb1(c.r), ToSrgb1(c.g), ToSrgb1(c.b));
}

// Эмулированная nearest-выборка по дробной позиции со смещением текстела.
vec3 Fetch(vec2 pos, vec2 off)
{
    pos = (floor(pos * uResolution + off) + vec2(0.5, 0.5)) / uResolution;
    return ToLinear(uBrightBoost * texture(uTexture, pos).rgb);
}

// Расстояние в эмулированных пикселях до ближайшего текстела.
vec2 Dist(vec2 pos)
{
    pos = pos * uResolution;
    return -((pos - floor(pos)) - vec2(0.5));
}

// 1D Gaussian.
float Gaus(float pos, float scale)
{
    return exp2(scale * pow(abs(pos), uShape));
}

// 3-отсчётный гауссов фильтр по горизонтали.
vec3 Horz3(vec2 pos, float off)
{
    vec3 b = Fetch(pos, vec2(-1.0, off));
    vec3 c = Fetch(pos, vec2( 0.0, off));
    vec3 d = Fetch(pos, vec2( 1.0, off));
    float dst = Dist(pos).x;

    float wb = Gaus(dst - 1.0, uHardPix);
    float wc = Gaus(dst + 0.0, uHardPix);
    float wd = Gaus(dst + 1.0, uHardPix);

    return (b*wb + c*wc + d*wd) / (wb + wc + wd);
}

// 5-отсчётный гауссов фильтр по горизонтали.
vec3 Horz5(vec2 pos, float off)
{
    vec3 a = Fetch(pos, vec2(-2.0, off));
    vec3 b = Fetch(pos, vec2(-1.0, off));
    vec3 c = Fetch(pos, vec2( 0.0, off));
    vec3 d = Fetch(pos, vec2( 1.0, off));
    vec3 e = Fetch(pos, vec2( 2.0, off));

    float dst = Dist(pos).x;

    float wa = Gaus(dst - 2.0, uHardPix);
    float wb = Gaus(dst - 1.0, uHardPix);
    float wc = Gaus(dst + 0.0, uHardPix);
    float wd = Gaus(dst + 1.0, uHardPix);
    float we = Gaus(dst + 2.0, uHardPix);

    return (a*wa + b*wb + c*wc + d*wd + e*we) / (wa + wb + wc + wd + we);
}

// 7-отсчётный гауссов фильтр по горизонтали (bloom).
vec3 Horz7(vec2 pos, float off)
{
    vec3 a = Fetch(pos, vec2(-3.0, off));
    vec3 b = Fetch(pos, vec2(-2.0, off));
    vec3 c = Fetch(pos, vec2(-1.0, off));
    vec3 d = Fetch(pos, vec2( 0.0, off));
    vec3 e = Fetch(pos, vec2( 1.0, off));
    vec3 f = Fetch(pos, vec2( 2.0, off));
    vec3 g = Fetch(pos, vec2( 3.0, off));

    float dst = Dist(pos).x;

    float wa = Gaus(dst - 3.0, uHardBloomPix);
    float wb = Gaus(dst - 2.0, uHardBloomPix);
    float wc = Gaus(dst - 1.0, uHardBloomPix);
    float wd = Gaus(dst + 0.0, uHardBloomPix);
    float we = Gaus(dst + 1.0, uHardBloomPix);
    float wf = Gaus(dst + 2.0, uHardBloomPix);
    float wg = Gaus(dst + 3.0, uHardBloomPix);

    return (a*wa + b*wb + c*wc + d*wd + e*we + f*wf + g*wg)
         / (wa + wb + wc + wd + we + wf + wg);
}

// Вес сканлайна.
float Scan(vec2 pos, float off)
{
    float dst = Dist(pos).y;
    return Gaus(dst + off, uHardScan);
}

// Вес сканлайна для bloom.
float BloomScan(vec2 pos, float off)
{
    float dst = Dist(pos).y;
    return Gaus(dst + off, uHardBloomScan);
}

vec3 Tri(vec2 pos)
{
    vec3 a = Horz3(pos, -1.0);
    vec3 b = Horz5(pos,  0.0);
    vec3 c = Horz3(pos,  1.0);

    float wa = Scan(pos, -1.0);
    float wb = Scan(pos,  0.0);
    float wc = Scan(pos,  1.0);

    return a*wa + b*wb + c*wc;
}

// Малый bloom.
vec3 Bloom(vec2 pos)
{
    vec3 a = Horz5(pos, -2.0);
    vec3 b = Horz7(pos, -1.0);
    vec3 c = Horz7(pos,  0.0);
    vec3 d = Horz7(pos,  1.0);
    vec3 e = Horz5(pos,  2.0);

    float wa = BloomScan(pos, -2.0);
    float wb = BloomScan(pos, -1.0);
    float wc = BloomScan(pos,  0.0);
    float wd = BloomScan(pos,  1.0);
    float we = BloomScan(pos,  2.0);

    return a*wa + b*wb + c*wc + d*wd + e*we;
}

// Искажение сканлайнов и края экрана.
vec2 Warp(vec2 pos)
{
    pos  = pos * 2.0 - 1.0;
    pos *= vec2(1.0 + (pos.y * pos.y) * WARP_X * uCurvature,
                1.0 + (pos.x * pos.x) * WARP_Y * uCurvature);
    return pos * 0.5 + 0.5;
}

// Теневая маска.
vec3 Mask(vec2 pos)
{
    vec3 mask = vec3(uMaskDark, uMaskDark, uMaskDark);

    // Сжатая TV-style теневая маска.
    if (uMaskType == 1.0)
    {
        // Сжатая TV-style теневая маска: блоки 2x2 со сдвигом по строкам.
        // Значение v - целое (mod 6), границы ветвей - целые: джиттер
        // fp32 не влияет на ветвление
        float v = mod(floor((pos.x - 0.0001) * 0.5) + 3.0 * floor((pos.y - 0.0001) * 0.5), 6.0);

        if      (v < 2.0) mask.r = uMaskLight;
        else if (v < 4.0) mask.g = uMaskLight;
        else              mask.b = uMaskLight;
    }
    // Апертурная решётка.
    else if (uMaskType == 2.0)
    {
        // Апертурная решётка: вертикальные полосы, период 3px. mod() даёт
        // фазу с зазором 0.5px от границ ветвей - в отличие от fract(),
        // который при константах ~1/3 и ~1/6 попадал точно на границу, и
        // джиттер fp32 «съедал» целые столбцы маски (широкие полосы)
        float px = mod(pos.x + 1.5, 3.0);

        if      (px < 1.0) mask.r = uMaskLight;
        else if (px < 2.0) mask.g = uMaskLight;
        else               mask.b = uMaskLight;
    }
    // Растянутая VGA-маска.
    else if (uMaskType == 3.0)
    {
        // Растянутая VGA-маска: сдвиг фазы по строкам, запас от границ ≥0.016
        float px = mod(pos.x * 1.166666666 + pos.y * 3.0 + 0.35, 6.0);

        if      (px < 2.0) mask.r = uMaskLight;
        else if (px < 4.0) mask.g = uMaskLight;
        else               mask.b = uMaskLight;
    }
    // VGA-маска.
    else if (uMaskType == 4.0)
    {
        // VGA-маска: сдвиг по парам строк; запас от границ ≥0.16
        float px = mod(pos.x + ceil(pos.y * 0.5) * 2.6666666, 6.0);

        if      (px < 2.0) mask.r = uMaskLight;
        else if (px < 4.0) mask.g = uMaskLight;
        else               mask.b = uMaskLight;
    }
    // VGA-маска #2.
    else if (uMaskType == 5.0)
    {
        // VGA-маска #2: период столбцов 3px со сдвигом по четвертям строк;
        // запас от границ ≥0.02
        float px = mod(pos.x * 0.333333333 + pos.y * 0.25 + 0.1, 1.0);

        if      (px < 0.3333) mask.r = uMaskLight;
        else if (px < 0.6666) mask.g = uMaskLight;
        else                  mask.b = uMaskLight;
    }

    return mask;
}

void main()
{
    vec2 pos = Warp(vUv);
    vec3 outColor = Tri(pos);

    // Добавляем bloom.
    outColor.rgb += Bloom(pos) * uBloomAmount;

    if (uMaskType > 0.0)
    {
        vec3 m = Mask(gl_FragCoord.xy);
        outColor.rgb *= m;
        // превью-свечение: маска различима и на тёмном содержимом
        outColor.rgb += 0.05 * (m - uMaskDark);
    }

    fragColor = vec4(ToSrgb(outColor.rgb), 1.0);
}`,
        },
        'scanlines-linear': {
            nameRu: 'Сканлайны (линейный)',
            nameEn: 'Scanlines (linear)',
            fsSource: `#version 300 es
/**
 * Fragment Shader — Scanlines (линейный свет).
 *
 * Простые сканлайны в линейном свете: щель сканлайна — провал косинусоидальной
 * формы заданной глубины и ширины; свет, забранный щелями, возвращается
 * (KEEP). Профиль усредняется по высоте экранного пикселя, а не сэмпляется
 * в его середине; строка занимает целое число экранок или ровно столько,
 * сколько строк у картинки (FIT).
 *
 * Параметры (uniform):
 *   uDepth — глубина щели (0.0–1.5+; >1 — чёрная полоса между строками)
 *   uWidth — доля строки,ваемая щелью (0.2–1.0)
 *   uKeep  — сколько света возвращается (0.0–1.0; меньше — темнее)
 *   uSoft  — мягкость растекания точки в соседнюю (0.0–1.0)
 *   uFit   — 0: целые экранки; 1: строки картинки
 */

precision highp float;

uniform sampler2D uTexture;
uniform vec2 uResolution;   // размер выхода (экранного буфера)
uniform vec2 uSourceSize;   // размер видео (источник текстелов)

uniform float uDepth;
uniform float uWidth;
uniform float uKeep;
uniform float uSoft;
uniform float uFit;

in vec2 vUv;
out vec4 fragColor;

const float PI2 = 6.28318530718;

// Текстел в линейном свете; за краями кадра — край.
vec3 lin(ivec2 p) {
    p = clamp(p, ivec2(0), ivec2(uSourceSize) - 1);
    return pow(texelFetch(uTexture, p, 0).rgb, vec3(2.2));
}

// Щель сканлайна — провал косинусоидальной формы глубины depth и ширины width.
vec3 dip(vec3 x, vec3 depth, float width) {
    return x - 0.5 * depth * (x + width / PI2 * sin(PI2 * x / width));
}

// Провал глубже 1 — чёрный до x0 от конца строки: щель толще.
vec3 dipTo(vec3 x, vec3 depth, float width, float x0) {
    if (x0 <= 0.0) return dip(x, depth, width);
    return dip(max(x, vec3(x0)), depth, width) - dip(vec3(x0), depth, width);
}

// ...и вниз до u где угодно, для строки силы amp: от tc до 1 - tc — плоская.
vec3 light(vec3 amp, vec3 tc, vec3 atTc, float u, vec3 depth, float width, float x0) {
    vec3 uu = vec3(u);
    vec3 head = amp * dipTo(min(uu, tc), depth, width, x0);
    vec3 flat_ = min(amp, vec3(1.0)) * clamp(uu - tc, vec3(0.0), 1.0 - 2.0 * tc);
    vec3 tail = amp * (atTc - dipTo(clamp(1.0 - uu, vec3(0.0), tc), depth, width, x0));
    return head + flat_ + tail;
}

void main() {
    vec2 pos = vUv * uSourceSize;           // текстелы поперёк, строки вниз
    vec2 foot = uSourceSize / uResolution;  // экранный пиксель в текстелах источника
    // Два текстела и две строки, между которыми стоит пиксель.
    vec2 b = pos - 0.5;
    vec2 i = floor(b);
    vec2 f = b - i;
    // Один растeкается в следующий на свой размер (резкий край) или больше.
    vec2 zone = min(vec2(1.0), mix(foot, max(foot, vec2(1.0, 0.5)), uSoft));
    vec2 k = clamp((f - 0.5) / zone + 0.5, 0.0, 1.0);
    // Пиксель, целиком лежащий в одном текстеле, не берёт ничего от соседнего.
    k = clamp((k - 0.001) / 0.998, 0.0, 1.0);
    ivec2 p = ivec2(i);
    vec3 top = mix(lin(p), lin(p + ivec2(1, 0)), k.x);
    vec3 bot = mix(lin(p + ivec2(0, 1)), lin(p + ivec2(1, 1)), k.x);
    vec3 col = mix(top, bot, k.y);

    vec3 depth = vec3(max(uDepth, 0.0001));
    float x0 = (uDepth > 1.0) ? uWidth * acos(2.0 / uDepth - 1.0) / PI2 : 0.0;
    // То, что забирают щели, возвращается — всё или сколько сказано KEEP.
    vec3 left = (x0 > 0.0) ? vec3(1.0 - uWidth) + 2.0 * dipTo(vec3(0.5 * uWidth), depth, uWidth, x0) : 1.0 - 0.5 * depth * uWidth;
    vec3 kept = (uKeep >= 1.0) ? left : mix(vec3(1.0), left, uKeep);
    vec3 amp = max(col / kept, vec3(0.000001));
    // Где кончается провал, или раньше, где строка passes полный свет.
    vec3 tc = uWidth * acos(clamp((2.0 / depth) * (1.0 - 1.0 / amp) - 1.0, -1.0, 1.0)) / PI2;
    vec3 atTc = dipTo(tc, depth, uWidth, x0);
    vec3 whole = 2.0 * amp * atTc + min(amp, vec3(1.0)) * (1.0 - 2.0 * tc);
    // Сколько экранок занимает сканлайн: столько, сколько строк у картинки,
    // или целое число — тогда каждый сканлайн одинаков при любом масштабе.
    float scale = 1.0 / foot.y;
    float period = (uFit == 0.0) ? max(1.0, floor(scale + 0.5)) : scale;
    // Доля пикселя от сканлайна, от его верха до низа.
    float row = pos.y * scale;
    float from = row / period;
    float to = (row + 1.0) / period;
    vec3 sum = (floor(to) - floor(from)) * whole
        + light(amp, tc, atTc, fract(to), depth, uWidth, x0) - light(amp, tc, atTc, fract(from), depth, uWidth, x0);
    fragColor = vec4(pow(max(sum * period, vec3(0.0)), vec3(1.0 / 2.2)), 1.0);
}`,
        },
        'phosphor-mask': {
            nameRu: 'Теневая маска',
            nameEn: 'Phosphor mask',
            fsSource: `#version 300 es

/**
 * Fragment Shader — Phosphor Mask.
 *
 * Реализация физической структуры люминофора кинескопа.
 * Моделирует субпиксельное распределение красного, зелёного и синего свечения.
 *
 * Поддерживаемые типы масок:
 * - Slot Mask (RGB RGB RGB) — тип 0.0
 * - Shadow Mask (staggered RGB) — тип 1.0
 * - Aperture Grille (вертикальные полосы) — тип 2.0
 * - Delta Mask (треугольное расположение) — тип 3.0
 * - Dot Trio (горизонтальные группы) — тип 4.0
 *
 * Uniforms:
 * - uTexture: входная текстура
 * - uResolution: разрешение экрана (vec2)
 * - uTime: время в секундах (float)
 * - uMaskType: тип маски (float: 0=slot, 1=shadow, 2=aperture, 3=delta, 4=dot)
 * - uMaskStrength: интенсивность маски (0.0–1.0)
 * - uMaskScale: масштаб маски (0.25–8.0)
 * - uMaskContrast: контраст маски (0.0–1.0)
 * - uCompensateBrightness: компенсация яркости (bool)
 *
 * Varyings:
 * - vUv: UV-координаты из Vertex Shader
 *
 * Output:
 * - fragColor: обработанный цвет с маской люминофора
 */

precision highp float;

uniform sampler2D uTexture;
uniform vec2 uResolution;
uniform float uTime;
uniform float uMaskType;
uniform float uMaskStrength;
uniform float uMaskScale;
uniform float uMaskContrast;
uniform bool uCompensateBrightness;

in vec2 vUv;

out vec4 fragColor;

/**
 * Вычислить яркость пикселя.
 *
 * @param color - цвет пикселя
 * @returns яркость по формуле Rec.709
 */
float calculateLuminance(vec3 color) {
    return dot(color, vec3(0.2126, 0.7152, 0.0722));
}

/**
 * Вычислить вес маски для субпикселя.
 *
 * @param subpixelId - идентификатор субпикселя (0, 1, 2)
 * @param maskType - тип маски (float)
 * @returns вес от 0.0 до 1.0
 */
float calculateMaskWeight(int subpixelId, float maskType) {
    float weight = 0.0;

    if (maskType < 0.5) {
        // Slot Mask: RGB RGB RGB
        weight = (subpixelId == 0) ? 1.0 : ((subpixelId == 1) ? 0.7 : 0.5);
    } else if (maskType < 1.5) {
        // Shadow Mask: staggered
        weight = (subpixelId == 0) ? 1.0 : ((subpixelId == 1) ? 0.8 : 0.6);
    } else if (maskType < 2.5) {
        // Aperture Grille: vertical stripes
        weight = (subpixelId == 0) ? 0.9 : ((subpixelId == 1) ? 1.0 : 0.9);
    } else if (maskType < 3.5) {
        // Delta Mask: triangular
        weight = (subpixelId == 0) ? 1.0 : ((subpixelId == 1) ? 0.7 : 0.8);
    } else {
        // Dot Trio: universal
        weight = (subpixelId == 0) ? 1.0 : ((subpixelId == 1) ? 0.85 : 0.65);
    }

    return weight;
}

/**
 * Применить маску к цвету.
 *
 * @param color - входной цвет
 * @param subpixelId - идентификатор субпикселя
 * @param maskWeight - вес маски
 * @param maskContrast - контраст маски
 * @return обработанный цвет
 */
vec3 applyMask(vec3 color, int subpixelId, float maskWeight, float maskContrast) {
    // Базовый вес с контрастом
    float baseWeight = mix(0.5, 1.0, maskWeight);
    float adjustedWeight = mix(baseWeight, maskWeight, maskContrast);

    // Применить к цвету
    vec3 maskColor = vec3(adjustedWeight);

    // Подсветка субпикселя
    if (subpixelId == 0) {
        maskColor.r = mix(maskColor.r, 1.0, uMaskStrength);
    } else if (subpixelId == 1) {
        maskColor.g = mix(maskColor.g, 1.0, uMaskStrength);
    } else {
        maskColor.b = mix(maskColor.b, 1.0, uMaskStrength);
    }

    return color * maskColor;
}

/**
 * Рассчитать компенсацию яркости.
 *
 * @return коэффициент компенсации (1.0–1.6)
 */
float calculateBrightnessGain() {
    // Средняя пропускная способность маски ~0.65
    // Компенсация = 1.0 / 0.65 ≈ 1.54
    return mix(1.0, 1.54, uMaskStrength);
}

/**
 * Вычислить идентификатор субпикселя по позиции.
 *
 * @param uv - UV-координаты
 * @param scale - масштаб маски
 * @param maskType - тип маски (float)
 * @return идентификатор субпикселя (0, 1, 2)
 */
int calculateSubpixelId(vec2 uv, float scale, float maskType) {
    // Нормализованная позиция с учётом масштаба
    float scaledUvX = uv.x * uResolution.x * scale;
    float scaledUvY = uv.y * uResolution.y * scale;

    int subpixelId = 0;

    if (maskType > 1.5 && maskType < 2.5) {
        // Aperture Grille: вертикальные полосы
        subpixelId = int(mod(floor(scaledUvX), 3.0));
    } else if (maskType > 2.5 && maskType < 3.5) {
        // Delta Mask: треугольное смещение
        int row = int(floor(scaledUvY));
        float phase = (mod(float(row), 2.0) == 0.0) ? 0.0 : 1.5;
        subpixelId = int(mod(floor(scaledUvX + phase), 3.0));
    } else {
        // Slot, Shadow, Dot Trio: горизонтальное расположение
        subpixelId = int(mod(floor(scaledUvX), 3.0));
    }

    return clamp(subpixelId, 0, 2);
}

void main() {
    // 1. Получаем цвет входного пикселя
    vec4 color = texture(uTexture, vUv);

    // 2. Вычисляем параметры маски
    int subpixelId = calculateSubpixelId(vUv, uMaskScale, uMaskType);

    // Вычисляем фазовый сдвиг для Shadow Mask
    float phaseShift = 0.0;
    if (uMaskType > 0.5 && uMaskType < 1.5) {
        float scaledUvY = vUv.y * uResolution.y * uMaskScale;
        phaseShift = mod(floor(scaledUvY), 2.0) * 0.5;
    }

    // Корректируем позицию для staggered масок
    vec2 adjustedUv = vUv;
    if (phaseShift > 0.0) {
        adjustedUv.x += phaseShift / (uResolution.x * uMaskScale);
    }

    // Пересчитываем субпиксель с фазовым сдвигом
    int adjustedSubpixelId = calculateSubpixelId(adjustedUv, uMaskScale, uMaskType);

    // 3. Получаем вес маски
    float maskWeight = calculateMaskWeight(adjustedSubpixelId, uMaskType);

    // 4. Применяем маску к цвету
    vec3 maskedColor = applyMask(
        color.rgb,
        adjustedSubpixelId,
        maskWeight,
        uMaskContrast
    );

    // 5. Компенсация яркости
    if (uCompensateBrightness) {
        float brightnessGain = calculateBrightnessGain();
        maskedColor *= brightnessGain;
    }

    // 6. Смешиваем с оригинальным цветом
    vec3 finalColor = mix(color.rgb, maskedColor, uMaskStrength);

    // 7. Тонкое превью-свечение субпикселей: на тёмном содержимом умножение
    //    ничего не меняет (чёрный остаётся чёрным), поэтому маска иначе
    //    не различима на тёмном фоне
    vec3 subTint = (adjustedSubpixelId == 0) ? vec3(1.0, 0.0, 0.0)
                 : (adjustedSubpixelId == 1) ? vec3(0.0, 1.0, 0.0)
                 : vec3(0.0, 0.0, 1.0);
    // Свечение пропорционально весу маски, иначе смена типа маски
    // на тёмном фоне не заметна
    finalColor += uMaskStrength * 0.10 * subTint * maskWeight;

    // 8. Возвращаем результат
    fragColor = vec4(finalColor, color.a);
}`,
        },
        'beam-profile': {
            nameRu: 'Профиль луча',
            nameEn: 'Beam profile',
            fsSource: `#version 300 es

/**
 * Fragment Shader — Beam Profile.
 *
 * Minimal implementation of the Electron Beam Profile used in the CRT pipeline.
 * The shader applies a simple Gaussian distribution based on vertical position.
 * Only a subset of the uniforms described in the specification is used.
 */

precision highp float;

uniform sampler2D uTexture;
uniform vec2 uResolution;
// Beam parameters – only a few are actually used here.
uniform float uBeamRadius;     // Standard deviation for Gaussian
uniform float uBeamIntensity;  // Peak intensity multiplier

in vec2 vUv;
out vec4 fragColor;

void main() {
  vec4 base = texture(uTexture, vUv);
  // Normalized vertical coordinate centered at 0.5
  float yNorm = vUv.y - 0.5;
  float gauss = exp(-yNorm * yNorm / (2.0 * uBeamRadius * uBeamRadius));
  float factor = clamp(uBeamIntensity * gauss, 0.0, 1.0);
  // На тёмном содержимом умножение ничего не даёт: добавляем слабое
  // свечение полосы луча, чтобы профиль был различим и на чёрном фоне
  vec3 beamGlow = vec3(max(uBeamIntensity - 1.0, 0.0)) * gauss * 0.35;
  fragColor = vec4(base.rgb * factor + beamGlow, base.a);
}`, 
        },
        'monochrome': {
            nameRu: 'Монохромный дисплей',
            nameEn: 'Monochrome display',
            // Требует feedback-буфер (остаточное послесвечение люминофора):
            // рендерер рисует эффект в ping-FBO и читает предыдущий кадр из pong-FBO.
            feedback: true,
            fsSource: `#version 300 es
/**
 * Fragment Shader — Монохромный дисплей.
 *
 * Люминофорный монохром: яркость кадра окрашивается в цвет свечения
 * фосфора. Референсные цвета — пресеты cool-retro-term (Swordfish90,
 * app/qml/ApplicationSettings.qml): Monochrome Green #0ccc68,
 * Default Amber #ff8100, Commodore PET #ffffff, Deep Blue #7fb4ff.
 *
 * Остаточное послесвечение (ghosting): предыдущий кадр читается из
 * feedback-буфера и затухает с каждом кадром — яркий след за движущимся
 * содержимым, как у реального люминофора.
 */

precision highp float;

uniform sampler2D uTexture;
uniform sampler2D uFeedback;
uniform float uFlipV;
uniform float uPhosphorColor; // 0 зелёный, 1 янтарный, 2 белый, 3 синий
uniform float uGhost;         // сила послесвечения 0..0.95 (0 = выкл)
uniform float uBrightness;    // яркость люминофора (реальные мониторы были очень яркими)

in vec2 vUv;
out vec4 fragColor;

const vec3 P_GREEN = vec3(0.0510, 0.8000, 0.4078); // #0ccc68
const vec3 P_AMBER = vec3(1.0000, 0.5059, 0.0000); // #ff8100
const vec3 P_WHITE = vec3(1.0000, 1.0000, 1.0000); // #ffffff
const vec3 P_BLUE  = vec3(0.4980, 0.7059, 1.0000); // #7fb4ff

vec3 phosphor() {
    if (uPhosphorColor < 0.5) return P_GREEN;
    if (uPhosphorColor < 1.5) return P_AMBER;
    if (uPhosphorColor < 2.5) return P_WHITE;
    return P_BLUE;
}

float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }

void main() {
    // Feedback-текстура записана в FBO: координата сэмплирования инвертируется,
    // когда вход читаётся без флипа (правило цепочки рендерера)
    vec2 fbUv = vec2(vUv.x, uFlipV > 0.5 ? vUv.y : 1.0 - vUv.y);

    vec3 src = texture(uTexture, vUv).rgb;
    vec3 prev = texture(uFeedback, fbUv).rgb;

    vec3 tint = phosphor();
    // Gain по яркости: реальные монохромные мониторы светили сильно;
    // пересвет обрезается клиппингом вывода
    vec3 cur = vec3(luma(src) * uBrightness) * tint;

    // Остаточное послесвечение: люминофор помнит предыдущий кадр.
    // max() не даёт статичной картинке пересветить — след виден только
    // за движущимся/меняющимся содержимым и затухает с каждым кадром.
    vec3 ghost = prev * uGhost;
    fragColor = vec4(max(cur, ghost), 1.0);
}`, 
        },
    };

    // Параметры эффектов: id -> [{ name, labelRu, labelEn, min, max, step, def, type? }]
    // type: 'bool' - uniform1i, слайдер не строится; по умолчанию float-слайдер.
    const PARAMS = {
        'rf-artifact': [
        ],
        'composite-crt': [
            { name: 'uCurvature', labelRu: 'Кривизна', labelEn: 'Curvature', min: 0, max: 1, step: 0.05, def: 1 },
        ],
        'pvm-sharp': [
        ],
        'monitor-1084': [
            { name: 'uCurvature', labelRu: 'Кривизна', labelEn: 'Curvature', min: 0, max: 1, step: 0.05, def: 1 },
        ],
        'tvline': [
            { name: 'uCurvature', labelRu: 'Кривизна', labelEn: 'Curvature', min: 0, max: 1, step: 0.05, def: 0 },
            { name: 'uBeamScale', labelRu: 'Масштаб луча', labelEn: 'Beam scale', min: 0.5, max: 3, step: 0.1, def: 1.4 },
            { name: 'uBeamSoft', labelRu: 'Мягкость луча', labelEn: 'Beam softness', min: 0, max: 2, step: 0.1, def: 0.5 },
            { name: 'uOvAdd', labelRu: 'Oversampling +', labelEn: 'Oversampling +', min: 0.5, max: 3, step: 0.1, def: 1.4 },
            { name: 'uOvSub', labelRu: 'Oversampling −', labelEn: 'Oversampling −', min: 0.5, max: 3, step: 0.1, def: 1.6 },
        ],
        'crt-lottes': [
            { name: 'uMaskType', labelRu: 'Тип маски', labelEn: 'Mask type', def: 5, type: 'enum', options: [
                { v: 0, ru: 'Без маски', en: 'No mask' },
                { v: 1, ru: 'Теневая TV-сжатая', en: 'TV shadow (compressed)' },
                { v: 2, ru: 'Апертурная решётка', en: 'Aperture grille' },
                { v: 3, ru: 'Растянутая VGA', en: 'Stretched VGA' },
                { v: 4, ru: 'VGA', en: 'VGA' },
                { v: 5, ru: 'VGA #2', en: 'VGA #2' },
            ] },
            { name: 'uHardScan', labelRu: 'Жёсткость сканлайнов', labelEn: 'Scanline hardness', min: -60, max: 0, step: 1, def: -35 },
            { name: 'uHardPix', labelRu: 'Жёсткость пикселей', labelEn: 'Pixel hardness', min: -40, max: 0, step: 1, def: -15 },
            { name: 'uMaskDark', labelRu: 'Тёмный канал маски', labelEn: 'Mask dark', min: 0, max: 2, step: 0.1, def: 0.6 },
            { name: 'uMaskLight', labelRu: 'Светлый канал маски', labelEn: 'Mask light', min: 0, max: 2, step: 0.1, def: 1.7 },
            { name: 'uBrightBoost', labelRu: 'Яркость', labelEn: 'Brightness', min: 0, max: 2, step: 0.05, def: 0.9 },
            { name: 'uHardBloomPix', labelRu: 'Bloom X', labelEn: 'Bloom X', min: -6, max: 0, step: 0.1, def: -3.2 },
            { name: 'uHardBloomScan', labelRu: 'Bloom Y', labelEn: 'Bloom Y', min: -10, max: 0, step: 0.1, def: -6 },
            { name: 'uBloomAmount', labelRu: 'Сила Bloom', labelEn: 'Bloom amount', min: 0, max: 1, step: 0.05, def: 0.15 },
            { name: 'uShape', labelRu: 'Форма ядра', labelEn: 'Kernel shape', min: 1, max: 6, step: 0.1, def: 2.7 },
            { name: 'uCurvature', labelRu: 'Кривизна', labelEn: 'Curvature', min: 0, max: 1, step: 0.05, def: 0 },
        ],
        'scanlines-linear': [
            { name: 'uDepth', labelRu: 'Глубина', labelEn: 'Depth', min: 0, max: 1.5, step: 0.05, def: 0.5 },
            { name: 'uWidth', labelRu: 'Ширина', labelEn: 'Width', min: 0.2, max: 1, step: 0.05, def: 1 },
            { name: 'uKeep', labelRu: 'Возврат света', labelEn: 'Keep light', min: 0, max: 1, step: 0.05, def: 1 },
            { name: 'uSoft', labelRu: 'Мягкость', labelEn: 'Softness', min: 0, max: 1, step: 0.05, def: 0.3 },
            { name: 'uFit', labelRu: 'Привязка к строкам', labelEn: 'Line fit', min: 0, max: 1, step: 1, def: 1 },
        ],
        'phosphor-mask': [
            { name: 'uMaskType', labelRu: 'Тип маски', labelEn: 'Mask type', def: 1, type: 'enum', options: [
                { v: 0, ru: 'Гребёнка (Slot)', en: 'Slot' },
                { v: 1, ru: 'Теневая (Shadow)', en: 'Shadow' },
                { v: 2, ru: 'Апертурная решётка', en: 'Aperture grille' },
                { v: 3, ru: 'Дельта (Delta)', en: 'Delta' },
                { v: 4, ru: 'Точечная триада (Dot Trio)', en: 'Dot trio' },
            ] },
            { name: 'uMaskStrength', labelRu: 'Сила маски', labelEn: 'Mask strength', min: 0, max: 1, step: 0.05, def: 0.5 },
            { name: 'uMaskScale', labelRu: 'Масштаб', labelEn: 'Scale', min: 0.25, max: 8, step: 0.25, def: 1 },
            { name: 'uMaskContrast', labelRu: 'Контраст маски', labelEn: 'Mask contrast', min: 0, max: 1, step: 0.05, def: 0.8 },
            { name: 'uCompensateBrightness', labelRu: 'Компенсация яркости', labelEn: 'Compensate brightness', def: 1, type: 'bool' },
        ],
        'beam-profile': [
            { name: 'uBeamRadius', labelRu: 'Радиус луча', labelEn: 'Beam radius', min: 0.1, max: 4, step: 0.1, def: 1 },
            { name: 'uBeamIntensity', labelRu: 'Интенсивность', labelEn: 'Intensity', min: 0, max: 2, step: 0.05, def: 1.2 },
        ],
        'monochrome': [
            { name: 'uPhosphorColor', labelRu: 'Цвет свечения', labelEn: 'Phosphor color', def: 0, type: 'enum', options: [
                { v: 0, ru: 'Зелёный', en: 'Green' },
                { v: 1, ru: 'Янтарный (оранжевый)', en: 'Amber (orange)' },
                { v: 2, ru: 'Белый', en: 'White' },
                { v: 3, ru: 'Синий', en: 'Blue' },
            ] },
            { name: 'uGhost', labelRu: 'Послесвечение люминофора', labelEn: 'Phosphor afterglow', min: 0, max: 0.95, step: 0.05, def: 0.75 },
            { name: 'uBrightness', labelRu: 'Яркость', labelEn: 'Brightness', min: 0.5, max: 3, step: 0.05, def: 2.2 },
        ],
    };

    // Порядок применения эффектов при комбинировании (сигнальные -> маски -> сканлайны)
    const ORDER = [
        'rf-artifact',
        'composite-crt',
        'monitor-1084',
        'pvm-sharp',
        'tvline',
        'crt-lottes',
        'beam-profile',
        'phosphor-mask',
        'monochrome',
        'scanlines-linear',
    ];

    global.CRTShaders = { EFFECTS, PARAMS, VS_SOURCE, ORDER };
})(typeof window !== 'undefined' ? window : this);
