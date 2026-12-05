/**
 * DisplayRenderer.js - Видеоподсистема отображения и масштабирования для БК
 * 
 * Архитектура:
 * BK emulator native framebuffer (512×256)
 *          ↓
 * DisplayRenderer (WebGL2 / WebGL1 / 2D Canvas Fallback)
 *          ↓
 * Экран браузера (целевой display canvas #BK_canvas)
 * 
 * Режимы вывода:
 * 1. Pixel Perfect: чистейший аппаратный Nearest-Neighbor с точным физическим разрешением.
 * 2. GPU Sharp-Bilinear: субпиксельный шейдер для устранения мерцания и неравномерности
 *    пикселей при дробном масштабировании под нестандартные viewport.
 * 3. Nearest Fallback: предсказуемое масштабирование при отключенном GPU или отсутствии WebGL.
 * 
 * (c) 2025-2026 - by Ivan "VDM" Kalininskiy <https://t.me/VanDamM>
 */

(function (global) {
    'use strict';

    const NATIVE_WIDTH = 512;
    const NATIVE_HEIGHT = 256;

    // Встроенный вершинный шейдер для полноэкранного квада
    const VS_SOURCE = `
        attribute vec2 aPosition;
        attribute vec2 aTexCoord;
        varying vec2 vTexCoord;
        void main() {
            gl_Position = vec4(aPosition, 0.0, 1.0);
            vTexCoord = aTexCoord;
        }
    `;

    // Встроенный фрагментный шейдер Nearest (Pixel Perfect)
    const FS_NEAREST_SOURCE = `
        precision highp float;
        varying vec2 vTexCoord;
        uniform sampler2D uTexture;
        void main() {
            gl_FragColor = texture2D(uTexture, vTexCoord);
        }
    `;

    // Встроенный фрагментный шейдер Sharp-Bilinear
    const FS_SHARP_BILINEAR_SOURCE = `
        precision highp float;
        varying vec2 vTexCoord;
        uniform sampler2D uTexture;
        uniform vec2 uSourceRes;
        uniform vec2 uTargetRes;

        void main() {
            vec2 scale = uTargetRes / uSourceRes;
            vec2 pos = vTexCoord * uSourceRes - 0.5;
            vec2 posFloor = floor(pos);
            vec2 posFract = fract(pos);
            
            // Плавный переход шириной ровно в 1 физический пиксель экрана
            vec2 sharpFract = clamp((posFract - 0.5) * scale + 0.5, 0.0, 1.0);
            vec2 sampleCoord = (posFloor + sharpFract + 0.5) / uSourceRes;
            
            gl_FragColor = texture2D(uTexture, sampleCoord);
        }
    `;

    /**
     * Создать и скомпилировать WebGL шейдер
     */
    function compileShader(gl, type, source) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
            const info = gl.getShaderInfoLog(shader);
            gl.deleteShader(shader);
            throw new Error('Ошибка компиляции шейдера: ' + info);
        }
        return shader;
    }

    /**
     * Создать WebGL программу из вершинного и фрагментного шейдеров
     */
    function createProgram(gl, vsSource, fsSource) {
        const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
        const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
        const program = gl.createProgram();
        gl.attachShader(program, vs);
        gl.attachShader(program, fs);
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
            const info = gl.getProgramInfoLog(program);
            gl.deleteProgram(program);
            throw new Error('Ошибка линковки программы: ' + info);
        }
        return program;
    }

    class DisplayRenderer {
        constructor() {
            this.canvas = null;
            this.gl = null;
            this.ctx2d = null;
            this.isWebGL = false;

            // WebGL ресурсы
            this.nearestProgram = null;
            this.sharpBilinearProgram = null;
            this.texture = null;
            this.quadBuffer = null;

            // Uniform locations
            this.sharpBilinearUniforms = {};

            // Текущее состояние вывода
            this.currentMode = 'pixel_perfect'; // 'pixel_perfect' | 'sharp_bilinear' | 'nearest_fallback'
            this.targetWidth = NATIVE_WIDTH;
            this.targetHeight = NATIVE_HEIGHT;
            this.lastResolutionInfo = null;

            // Размеры текстуры источника (поддерживает 512×256 БК и 1024×768 AZBK VGA)
            this.texWidth = NATIVE_WIDTH;
            this.texHeight = NATIVE_HEIGHT;

            // CRT-эффекты (только WebGL2): кэш программ, FBO цепочки и счётчик кадров
            this.crtPrograms = {};
            this.crtFbos = [];
            this.crtFboSize = null;
            // Ping-pong FBO для эффектов с послесвечением (feedback: true)
            this.crtFeedbackFbos = [];
            this.crtFeedbackSize = null;
            this.crtFeedbackIdx = 0;
            // Служебная программа копирования (результат feedback-эффекта в цепочку):
            // undefined = ещё не создавалась, null = ошибка компиляции
            this.crtCopyProgram = undefined;
            this.isWebGL2 = false;
            this.frameCount = 0;

            // Флаг готовности
            this.isReady = false;

            // Callback на вывод каждого кадра (для видеозаписи и захвата)
            this.onFrameCallback = null;
        }

        /**
         * Инициализировать рендерер с целевым DOM canvas
         * @param {HTMLCanvasElement|string} canvasOrId
         * @returns {boolean} Успешность инициализации
         */
        init(canvasOrId) {
            this.canvas = typeof canvasOrId === 'string' ? document.getElementById(canvasOrId) : canvasOrId;
            if (!this.canvas) {
                console.error('[DisplayRenderer] Канвас не найден:', canvasOrId);
                return false;
            }

            // Пытаемся получить WebGL контекст с сохранением буфера для корректной работы скриншотов
            const glOptions = {
                alpha: false,
                depth: false,
                stencil: false,
                antialias: false,
                preserveDrawingBuffer: true,
                powerPreference: 'high-performance'
            };

            const gl2 = this.canvas.getContext('webgl2', glOptions);
            this.gl = gl2 ||
                      this.canvas.getContext('webgl', glOptions) ||
                      this.canvas.getContext('experimental-webgl', glOptions);
            this.isWebGL2 = Boolean(gl2);

            if (this.gl) {
                try {
                    this._initWebGL();
                    this.isWebGL = true;
                    if (global.displayModeManager) {
                        global.displayModeManager.setWebglSupported(true);
                    }
                    console.log('[DisplayRenderer] WebGL успешно инициализирован');
                } catch (e) {
                    console.warn('[DisplayRenderer] Ошибка инициализации WebGL шейдеров, переключение на 2D:', e);
                    this.gl = null;
                    this.isWebGL = false;
                }
            }

            if (!this.isWebGL) {
                // Fallback на обычный Canvas 2D
                this.ctx2d = this.canvas.getContext('2d', { willReadFrequently: false });
                if (global.displayModeManager) {
                    global.displayModeManager.setWebglSupported(false);
                }
                console.log('[DisplayRenderer] Работа в режиме 2D Canvas Fallback');
            }

            this.isReady = true;
            return true;
        }

        /**
         * Настройка WebGL геометрии, шейдеров и текстур
         * @private
         */
        _initWebGL() {
            const gl = this.gl;

            // Компиляция программ
            this.nearestProgram = createProgram(gl, VS_SOURCE, FS_NEAREST_SOURCE);
            this.sharpBilinearProgram = createProgram(gl, VS_SOURCE, FS_SHARP_BILINEAR_SOURCE);

            // Получение locations для sharp-bilinear программы
            this.sharpBilinearUniforms = {
                uTexture: gl.getUniformLocation(this.sharpBilinearProgram, 'uTexture'),
                uSourceRes: gl.getUniformLocation(this.sharpBilinearProgram, 'uSourceRes'),
                uTargetRes: gl.getUniformLocation(this.sharpBilinearProgram, 'uTargetRes')
            };

            // Геометрия полноэкранного квада (X, Y, U, V)
            // Примечание: в WebGL Y идет снизу вверх, а в Canvas — сверху вниз.
            // Маппим V координаты 0.0 на верх и 1.0 на низ для корректной ориентации без лишних копирований.
            const quadVertices = new Float32Array([
                // X,     Y,     U,   V
                -1.0, -1.0,   0.0, 1.0,
                 1.0, -1.0,   1.0, 1.0,
                -1.0,  1.0,   0.0, 0.0,
                 1.0,  1.0,   1.0, 0.0
            ]);

            this.quadBuffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, quadVertices, gl.STATIC_DRAW);

            // Создание текстуры 512×256
            this.texture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, this.texture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

            // Выделяем память под текстуру 512×256 RGBA
            gl.texImage2D(
                gl.TEXTURE_2D, 0, gl.RGBA,
                NATIVE_WIDTH, NATIVE_HEIGHT, 0,
                gl.RGBA, gl.UNSIGNED_BYTE, null
            );
        }

        /**
         * Задать физический и визуальный размер области вывода канваса
         * @param {number} width - Физическая ширина в px
         * @param {number} height - Физическая высота в px
         * @param {string} mode - 'pixel_perfect' | 'sharp_bilinear' | 'nearest_fallback'
         * @param {object} [resolutionInfo] - Диагностическая информация
         */
        setDisplaySize(width, height, mode, resolutionInfo) {
            const w = Math.max(1, Math.floor(width));
            const h = Math.max(1, Math.floor(height));

            this.targetWidth = w;
            this.targetHeight = h;
            this.currentMode = mode;
            this.lastResolutionInfo = resolutionInfo || null;

            if (this.canvas) {
                // Физический размер буфера канваса
                if (this.canvas.width !== w) this.canvas.width = w;
                if (this.canvas.height !== h) this.canvas.height = h;

                // Отображаемый CSS размер (ровно 1-в-1 с физическим размером буфера)
                this.canvas.style.width = w + 'px';
                this.canvas.style.height = h + 'px';
                this.canvas.style.aspectRatio = w + ' / ' + h;

                // Для nearest и pixel perfect выставляем свойство pixelated
                if (mode === 'pixel_perfect' || mode === 'nearest_fallback') {
                    this.canvas.style.imageRendering = 'pixelated';
                } else {
                    // При sharp-bilinear шейдер выполняет фильтрацию сам на GPU
                    this.canvas.style.imageRendering = 'auto';
                }
            }

            if (this.isWebGL && this.gl) {
                this.gl.viewport(0, 0, w, h);
            }
        }

        /**
         * Отрисовать кадр из native framebuffer БК (512×256)
         * @param {HTMLCanvasElement|ImageData} sourceFrame - Исходный кадр 512×256
         */
        present(sourceFrame) {
            if (!this.isReady || !sourceFrame) return;
            this.frameCount++;

            if (this.isWebGL && this.gl) {
                this._renderWebGL(sourceFrame);
            } else if (this.ctx2d) {
                this._render2D(sourceFrame);
            }

            // Уведомление слушателей кадра (для записи видео без потерь)
            if (this.onFrameCallback) {
                try {
                    this.onFrameCallback(sourceFrame);
                } catch (e) {
                    console.error('[DisplayRenderer] onFrameCallback error:', e);
                }
            }
        }

        /**
         * Рендеринг кадра через WebGL
         * @private
         */
        _renderWebGL(sourceFrame) {
            const gl = this.gl;
            const srcW = sourceFrame.width || NATIVE_WIDTH;
            const srcH = sourceFrame.height || NATIVE_HEIGHT;

            this._uploadSourceFrame(sourceFrame, srcW, srcH);

            // Цепочка CRT-эффектов (только WebGL2): эффекты применяются
            // последовательно в порядке CRTShaders.ORDER; при выключенных
            // эффектах или ошибке компиляции — откат на обычную масштабацию.
            if (this.isWebGL2 && global.CRTShaders) {
                const crtList = this._activeCRTEffects();
                if (crtList.length > 0 && this._renderCRTChain(crtList, srcW, srcH)) {
                    return;
                }
            }

            let program;
            if (this.currentMode === 'sharp_bilinear') {
                // GPU Sharp-Bilinear шейдер: требует линейную фильтрацию текстуры
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

                program = this.sharpBilinearProgram;
                gl.useProgram(program);

                gl.uniform1i(this.sharpBilinearUniforms.uTexture, 0);
                gl.uniform2f(this.sharpBilinearUniforms.uSourceRes, srcW, srcH);
                gl.uniform2f(this.sharpBilinearUniforms.uTargetRes, this.targetWidth, this.targetHeight);
            } else {
                // Pixel Perfect и Nearest Fallback: максимально простой и быстрый Nearest path
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

                program = this.nearestProgram;
                gl.useProgram(program);
            }

            // Настройка атрибутов вершинного буфера
            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);

            const aPosition = gl.getAttribLocation(program, 'aPosition');
            const aTexCoord = gl.getAttribLocation(program, 'aTexCoord');

            gl.enableVertexAttribArray(aPosition);
            gl.vertexAttribPointer(aPosition, 2, gl.FLOAT, false, 16, 0);

            gl.enableVertexAttribArray(aTexCoord);
            gl.vertexAttribPointer(aTexCoord, 2, gl.FLOAT, false, 16, 8);

            // Отрисовка полноэкранного квада
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }

        /**
         * Загрузка кадра источника в текстуру (общий шаг для всех режимов)
         * @private
         */
        _uploadSourceFrame(sourceFrame, srcW, srcH) {
            const gl = this.gl;

            // Обновляем текстуру кадра
            gl.bindTexture(gl.TEXTURE_2D, this.texture);

            // Если размер источника изменился (например, переключение на AZBK 1024×768), перевыделяем текстуру
            if (this.texWidth !== srcW || this.texHeight !== srcH) {
                gl.texImage2D(
                    gl.TEXTURE_2D, 0, gl.RGBA,
                    srcW, srcH, 0,
                    gl.RGBA, gl.UNSIGNED_BYTE, null
                );
                this.texWidth = srcW;
                this.texHeight = srcH;
            }

            if (sourceFrame instanceof ImageData) {
                gl.texSubImage2D(
                    gl.TEXTURE_2D, 0, 0, 0,
                    srcW, srcH,
                    gl.RGBA, gl.UNSIGNED_BYTE, sourceFrame.data
                );
            } else {
                // Если передан offscreen canvas или image
                gl.texSubImage2D(
                    gl.TEXTURE_2D, 0, 0, 0,
                    gl.RGBA, gl.UNSIGNED_BYTE, sourceFrame
                );
            }
        }

        /**
         * Активные CRT-эффекты: список id в порядке применения цепочки
         * @private
         */
        _activeCRTEffects() {
            const mgr = global.displayModeManager;
            const shaders = global.CRTShaders;
            if (!mgr || !shaders) return [];
            const enabled = Array.isArray(mgr.crtEffects) ? mgr.crtEffects : [];
            const order = Array.isArray(shaders.ORDER) ? shaders.ORDER : Object.keys(shaders.EFFECTS);
            return order.filter((id) => enabled.indexOf(id) !== -1 && shaders.EFFECTS[id]);
        }

        /**
         * Компиляция и кэш CRT-программы (адаптерный VS + фрагментный шейдер эффекта)
         * @private
         */
        _ensureCRTProgram(id) {
            const gl = this.gl;
            const shaders = global.CRTShaders;
            const program = createProgram(gl, shaders.VS_SOURCE, shaders.EFFECTS[id].fsSource);

            // Кэш locations: базовые uniform + параметры эффекта
            const locs = {};
            const names = ['uTexture', 'uSourceSize', 'uResolution', 'uTime', 'uFrame', 'uFlipV'];
            if (shaders.EFFECTS[id].feedback === true) {
                names.push('uFeedback');
            }
            for (const p of (shaders.PARAMS[id] || [])) {
                names.push(p.name);
            }
            for (const name of names) {
                locs[name] = gl.getUniformLocation(program, name);
            }

            this.crtPrograms[id] = { program, locs };
            return this.crtPrograms[id];
        }

        /**
         * Подготовить (скомпилировать и закэшировать) программу эффекта
         * @private
         * @returns {object|null} {program, locs} или null при ошибке компиляции
         */
        _prepareCRTEntry(id) {
            const cached = this.crtPrograms[id];
            if (cached !== undefined) {
                return cached; // null = ошибка уже залогирована ранее
            }
            let entry = null;
            try {
                entry = this._ensureCRTProgram(id);
            } catch (e) {
                console.warn('[DisplayRenderer] CRT-эффект "' + id + '": ошибка компиляции, пропуск:', e);
            }
            this.crtPrograms[id] = entry;
            return entry;
        }

        /**
         * Гарантировать пул FBO размером источника для промежуточных результатов цепочки
         * @private
         */
        _ensureCRTFbos(count, srcW, srcH) {
            const gl = this.gl;
            if (this.crtFboSize && this.crtFboSize.w === srcW && this.crtFboSize.h === srcH &&
                this.crtFbos.length >= count) {
                return;
            }

            for (const f of this.crtFbos) {
                gl.deleteFramebuffer(f.fb);
                gl.deleteTexture(f.tex);
            }
            this.crtFbos = [];
            this.crtFboSize = { w: srcW, h: srcH };

            for (let i = 0; i < count; i++) {
                const tex = gl.createTexture();
                gl.bindTexture(gl.TEXTURE_2D, tex);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, srcW, srcH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

                const fb = gl.createFramebuffer();
                gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
                gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);

                this.crtFbos.push({ fb, tex, w: srcW, h: srcH });
            }
        }

        /**
         * Рендер кадра цепочкой активных CRT-эффектов:
         * вход каждого эффекта — выход предыдущего (или текстура кадра БК),
         * выход последнего — экран, остальных — FBO размером источника.
         * uResolution промежуточных проходов = размер FBO (как в CrtShaderTube),
         * последнего = размер экрана.
         * @private
         * @returns {boolean} true если кадр отрендерен CRT-цепочкой
         */
        _renderCRTChain(list, srcW, srcH) {
            const gl = this.gl;

            // Компилируем программы цепочки; при ошибке одного эффекта
            // пропускаем его — остальные продолжают работать
            const entries = [];
            for (const id of list) {
                const entry = this._prepareCRTEntry(id);
                if (entry) entries.push({ id, entry });
            }
            if (entries.length === 0) return false;

            this._ensureCRTFbos(entries.length - 1, srcW, srcH);

            // Эффекты с послесвечением (feedback: true) требуют ping-pong FBO;
            // если таких нет — освобождаем буферы (эффект мог выключить пользователь)
            const hasFeedback = entries.some(function (e) {
                return global.CRTShaders.EFFECTS[e.id].feedback === true;
            });
            if (hasFeedback) {
                this._ensureCRTFeedbackFbos(srcW, srcH);
            } else if (this.crtFeedbackFbos.length > 0) {
                this._disposeCRTFeedbackFbos();
            }

            // Эффекты выполняют собственную передискретизацию: nearest-фильтрация
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

            let inputTex = this.texture; // источник — текстура кадра БК
            const mgr = global.displayModeManager;

            for (let i = 0; i < entries.length; i++) {
                const id = entries[i].id;
                const entry = entries[i].entry;
                const isLast = i === entries.length - 1;
                const target = isLast ? null : this.crtFbos[i];
                const isFeedback = global.CRTShaders.EFFECTS[id].feedback === true;
                // Feedback-эффект рисуется в ping-FBO; результат копируется в целевой
                // target цепочки (экран или FBO) отдельным проходом
                const drawTarget = isFeedback ? this.crtFeedbackFbos[this.crtFeedbackIdx] : target;

                gl.bindFramebuffer(gl.FRAMEBUFFER, drawTarget ? drawTarget.fb : null);
                const vw = drawTarget ? drawTarget.w : this.targetWidth;
                const vh = drawTarget ? drawTarget.h : this.targetHeight;
                gl.viewport(0, 0, vw, vh);

                const locs = entry.locs;
                gl.useProgram(entry.program);

                gl.activeTexture(gl.TEXTURE0);
                gl.bindTexture(gl.TEXTURE_2D, inputTex);
                gl.uniform1i(locs.uTexture, 0);
                gl.uniform2f(locs.uSourceSize, srcW, srcH);
                gl.uniform2f(locs.uResolution, vw, vh);
                gl.uniform1f(locs.uTime, performance.now() / 1000);
                gl.uniform1f(locs.uFrame, this.frameCount);
                // Прочитанные из FBO проходы инвертируют V (запись в FBO
                // меняет порядок строк относительно текстуры-источника)
                gl.uniform1f(locs.uFlipV, i === 0 ? 0.0 : 1.0);

                if (isFeedback) {
                    // Предыдущий кадр послесвечения — из pong-FBO (юнит 1)
                    gl.activeTexture(gl.TEXTURE1);
                    gl.bindTexture(gl.TEXTURE_2D, this.crtFeedbackFbos[1 - this.crtFeedbackIdx].tex);
                    gl.uniform1i(locs.uFeedback, 1);
                }

                const params = (mgr && mgr.crtParams && mgr.crtParams[id]) || {};
                for (const p of (global.CRTShaders.PARAMS[id] || [])) {
                    const value = (params[p.name] !== undefined) ? params[p.name] : p.def;
                    if (p.type === 'bool') {
                        gl.uniform1i(locs[p.name], value ? 1 : 0);
                    } else {
                        gl.uniform1f(locs[p.name], value);
                    }
                }

                // Полноэкранный квад (та же геометрия, что у базового рендерера)
                gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
                const aPosition = gl.getAttribLocation(entry.program, 'aPosition');
                const aTexCoord = gl.getAttribLocation(entry.program, 'aTexCoord');
                gl.enableVertexAttribArray(aPosition);
                gl.vertexAttribPointer(aPosition, 2, gl.FLOAT, false, 16, 0);
                gl.enableVertexAttribArray(aTexCoord);
                gl.vertexAttribPointer(aTexCoord, 2, gl.FLOAT, false, 16, 8);

                gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

                if (isFeedback) {
                    // Копируем результат в целевой target цепочки и меняем ping/pong
                    this._blitCRTTexture(
                        drawTarget.tex,
                        target ? target.fb : null,
                        target ? target.w : this.targetWidth,
                        target ? target.h : this.targetHeight
                    );
                    this.crtFeedbackIdx = 1 - this.crtFeedbackIdx;
                }

                if (!isLast) inputTex = this.crtFbos[i].tex;
            }
            return true;
        }

        /**
         * Ping-pong FBO для эффектов с послесвечением (размер источника,
         * NEAREST; при создании очищаются в чёрный — первый кадр не
         * сэмплирует мусор)
         * @private
         */
        _ensureCRTFeedbackFbos(srcW, srcH) {
            const gl = this.gl;
            if (this.crtFeedbackSize && this.crtFeedbackSize.w === srcW &&
                this.crtFeedbackSize.h === srcH && this.crtFeedbackFbos.length === 2) {
                return;
            }
            this._disposeCRTFeedbackFbos();
            this.crtFeedbackSize = { w: srcW, h: srcH };

            for (let i = 0; i < 2; i++) {
                const tex = gl.createTexture();
                gl.bindTexture(gl.TEXTURE_2D, tex);
                gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, srcW, srcH, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
                gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

                const fb = gl.createFramebuffer();
                gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
                gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
                gl.clearColor(0, 0, 0, 1);
                gl.clear(gl.COLOR_BUFFER_BIT);

                this.crtFeedbackFbos.push({ fb: fb, tex: tex, w: srcW, h: srcH });
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }

        /**
         * Освободить ping-pong FBO послесвечения
         * @private
         */
        _disposeCRTFeedbackFbos() {
            const gl = this.gl;
            for (const f of this.crtFeedbackFbos) {
                gl.deleteFramebuffer(f.fb);
                gl.deleteTexture(f.tex);
            }
            this.crtFeedbackFbos = [];
            this.crtFeedbackSize = null;
            this.crtFeedbackIdx = 0;
        }

        /**
         * Служебная программа: простое копирование текстуры (VS + минимальный FS)
         * @private
         * @returns {object|null} {program, locs} или null при ошибке
         */
        _ensureCopyProgram() {
            if (this.crtCopyProgram !== undefined) return this.crtCopyProgram;
            const gl = this.gl;
            const fsSource = `#version 300 es
precision highp float;
uniform sampler2D uTexture;
in vec2 vUv;
out vec4 fragColor;
void main() { fragColor = texture(uTexture, vUv); }`;
            try {
                const program = createProgram(gl, global.CRTShaders.VS_SOURCE, fsSource);
                this.crtCopyProgram = {
                    program: program,
                    locs: {
                        uTexture: gl.getUniformLocation(program, 'uTexture'),
                        uFlipV: gl.getUniformLocation(program, 'uFlipV'),
                    },
                };
            } catch (e) {
                console.warn('[DisplayRenderer] CRT copy program: ошибка компиляции:', e);
                this.crtCopyProgram = null;
            }
            return this.crtCopyProgram;
        }

        /**
         * Копировать текстуру FBO в целевой framebuffer (экран или FBO цепочки).
         * Чтение из FBO — с флипом строк (uFlipV = 1, правило цепочки)
         * @private
         */
        _blitCRTTexture(tex, fb, w, h) {
            const gl = this.gl;
            const entry = this._ensureCopyProgram();
            if (!entry) return;

            gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
            gl.viewport(0, 0, w, h);
            gl.useProgram(entry.program);

            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.uniform1i(entry.locs.uTexture, 0);
            gl.uniform1f(entry.locs.uFlipV, 1.0);

            gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
            const aPosition = gl.getAttribLocation(entry.program, 'aPosition');
            const aTexCoord = gl.getAttribLocation(entry.program, 'aTexCoord');
            gl.enableVertexAttribArray(aPosition);
            gl.vertexAttribPointer(aPosition, 2, gl.FLOAT, false, 16, 0);
            gl.enableVertexAttribArray(aTexCoord);
            gl.vertexAttribPointer(aTexCoord, 2, gl.FLOAT, false, 16, 8);

            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }

        /**
         * Рендеринг кадра через 2D Canvas Fallback
         * @private
         */
        _render2D(sourceFrame) {
            const ctx = this.ctx2d;
            const srcW = sourceFrame.width || NATIVE_WIDTH;
            const srcH = sourceFrame.height || NATIVE_HEIGHT;
            ctx.imageSmoothingEnabled = false;

            if (sourceFrame instanceof ImageData) {
                // Если передан ImageData, создаем или подстраиваем вспомогательный offscreen холст
                if (!this._tmpCanvas || this._tmpCanvas.width !== srcW || this._tmpCanvas.height !== srcH) {
                    this._tmpCanvas = document.createElement('canvas');
                    this._tmpCanvas.width = srcW;
                    this._tmpCanvas.height = srcH;
                    this._tmpCtx = this._tmpCanvas.getContext('2d');
                }
                this._tmpCtx.putImageData(sourceFrame, 0, 0);
                ctx.drawImage(this._tmpCanvas, 0, 0, srcW, srcH, 0, 0, this.targetWidth, this.targetHeight);
            } else {
                ctx.drawImage(sourceFrame, 0, 0, srcW, srcH, 0, 0, this.targetWidth, this.targetHeight);
            }
        }

        /**
         * Задать callback для каждого выведенного кадра
         * @param {Function|null} callback
         */
        setOnFrame(callback) {
            this.onFrameCallback = (typeof callback === 'function') ? callback : null;
        }

        /**
         * Получить холст для сохранения чистого скриншота без артефактов
         * @returns {HTMLCanvasElement}
         */
        getScreenshotCanvas() {
            return this.canvas;
        }
    }

    // Экспортируем в глобальную область
    global.DisplayRenderer = DisplayRenderer;
    global.displayRenderer = new DisplayRenderer();

})(typeof window !== 'undefined' ? window : this);
