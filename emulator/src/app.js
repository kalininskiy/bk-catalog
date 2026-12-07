/**
 * Эмулятор советского 16-битного компьютера семейства Электроника БК-0010/БК-0011М
 * Soviet 16-bit computer family "Elektronika BK-0010/BK-0011M" emulator
 * 
 * BK-0010/0011M Emulator Application
 * Main application file
 * 
 * This file contains:
 * - Emulator object (singleton pattern for main entry point)
 * - Main emulation loop (FPS management and CPU execution)
 * - File loading handlers (ROM, BIN, COD, disk images)
 * - Keyboard event handlers (physical and on-screen keyboard)
 * - UI event handlers and update loop
 * - User interface functions (boot menu, settings, controls)
 * - Fullscreen mode management
 * - Initialization code
 * 
 * Architecture:
 * - Uses singleton pattern for Emulator object
 * - Event-driven architecture for user input
 * - Periodic UI updates (every 3 seconds)
 * - Frame-based main loop with configurable FPS
 * 
 * (c) 2025-2026 - by Ivan "VDM" Kalininskiy <https://t.me/VanDamM>
 */

// =====================================================
// Emulator - Main Entry Point (Singleton)
// =====================================================

var Emulator = (function() {
    
    // Private state
    var _initialized = false;
    var _components = {};
    
    // Public API
    var self = {
        // Core components (initialized later)
        base: null,
        cpu: null,
        dbg: null,
        bkkeys: null,
        keymap: null,
        joyMapper: null,
        gamepadHandler: null,
        fdc: null,
        
        // UI state
        soundOn: 1,
        overJoystick: 0,
        fullScreen: 0,
        touchButtons: true,
        
        // Runtime state
        autokeys: [],
        loadDsk: [],
        
        // Constants reference
        CONST: null
    };
    
    /**
     * Initialize the emulator
     */
    self.init = function() {
        if (_initialized) {
            console.warn('Emulator already initialized');
            return;
        }
        
        // Store constants reference
        self.CONST = BK_CONSTANTS;
        
        // Create core components
        self.dbg = new DBG();
        self.base = new BaseBK001x();
        self.cpu = new K1801VM1();
        self.bkkeys = new BKkeys();
        self.keymap = new KeyMapper();
        self.joyMapper = (typeof JoystickMapper !== 'undefined') ? new JoystickMapper() : null;
        self.gamepadHandler = (typeof GamepadHandler !== 'undefined') ? new GamepadHandler() : null;
        self.fdc = new FDDController();
        
        // IMPORTANT: Set global references BEFORE cpu.reset()
        // because cpu_K1801VM1.js uses global 'base' variable
        base = self.base;
        cpu = self.cpu;
        if (self.base && self.base.setCpu) {
            self.base.setCpu(self.cpu);
        } else if (self.base) {
            self.base.cpu = self.cpu;
        }
        dbg = self.dbg;
        bkkeys = self.bkkeys;
        keymap = self.keymap;
        joyMapper = self.joyMapper;
        gamepadHandler = self.gamepadHandler;
        fdc = self.fdc;
        self.videoRecorder = (typeof bkVideoRecorder !== 'undefined') ? bkVideoRecorder : null;
        if (self.videoRecorder) {
            self.videoRecorder.emulator = self;
        }
        videoRecorder = self.videoRecorder;
        
        // Setup keyboard event handlers
        document.onkeypress = keyact;
        document.onkeydown = keyact;
        document.onkeyup = keyact;
        
        // Setup gamepad status callback and restore saved settings
        if (self.gamepadHandler) {
            self.gamepadHandler.onStatusChange = function() {
                updateGamepadStatusUI();
            };
            try {
                var savedMode = localStorage.getItem('bk_gamepad_mode');
                var m = 3; // По умолчанию: Порт 177714 + Клавиатура (рекомендуется)
                if (savedMode !== null) {
                    m = parseInt(savedMode, 10);
                }
                self.gamepadHandler.setMode(m, self.keymap);
                var modeSelect = GE("gamepad_mode");
                if (modeSelect) modeSelect.value = m;
                var savedDiag = localStorage.getItem('bk_gamepad_diagonals');
                if (savedDiag !== null) {
                    var d = (savedDiag === '1');
                    self.gamepadHandler.useDiagonals = d;
                    var diagCheckbox = GE("gamepad_diagonals");
                    if (diagCheckbox) diagCheckbox.checked = d;
                }
            } catch (e) {}
            updateGamepadStatusUI();
            if (typeof updateTopControlsUI === 'function') {
                updateTopControlsUI();
            }
        }
        
        // Reset CPU (now safe - global 'base' is set)
        self.cpu.reset();
        
        _initialized = true;
        console.log('Emulator initialized');
    };
    
    /**
     * Check if emulator is initialized
     */
    self.isInitialized = function() {
        return _initialized;
    };
    
    /**
     * Get component by name
     */
    self.getComponent = function(name) {
        return _components[name] || self[name];
    };
    
    /**
     * Save emulator state to JSON object
     * Captures CPU registers and full memory dump + system configuration
     * @returns {Object} State object with version, cpu, and system data
     */
    self.saveState = function() {
        if (!_initialized) {
            console.error('Emulator not initialized');
            return null;
        }
        
        pauseEmulationForSaveLoad();
        try {
            var state = {
                version: 2,
                timestamp: new Date().toISOString(),
                cpu: self.cpu.getCPUState(),
                system: self.base.getState()
            };
            
            console.log('State saved: ' + state.timestamp);
            return state;
        } finally {
            resumeEmulationAfterSaveLoad();
        }
    };
    
    /**
     * Load emulator state from JSON object
     * Restores CPU registers and full memory + system configuration
     * @param {Object} stateData - State object previously saved by saveState()
     * @returns {boolean} True if state was successfully restored
     */
    self.loadState = function(stateData) {
        if (!_initialized) {
            console.error('Emulator not initialized');
            return false;
        }
        
        pauseEmulationForSaveLoad();
        try {
            // Сначала система (память, устройства, экран), затем CPU
            self.base.setState(stateData.system);
            self.cpu.setCPUState(stateData.cpu);
            
            // Синхронизировать счётчики циклов устройств с CPU
            self.base.syncCyclesAfterRestore(self.cpu.Cycles);
            
            console.log('State loaded: ' + stateData.timestamp);
            return true;
        } catch (err) {
            console.error('Failed to load state: ' + err);
            return false;
        } finally {
            resumeEmulationAfterSaveLoad();
        }
    };
    
    /**
     * Прямая загрузка BIN файла в память
     */
    self.directLoadBIN = function(bytes, startAddress, autoRun) {
        if (!_initialized) {
            throw new Error('Emulator not initialized');
        }
        return self.base.directLoadBIN(bytes, startAddress, autoRun);
    };

    /**
     * Программная смена платформы
     */
    self.setPlatform = function(mode) {
        if (!_initialized) {
            throw new Error('Emulator not initialized');
        }
        var targetMode = mode;
        if (targetMode === 'БК0010' || targetMode === 'BK0010') targetMode = 'B10';
        else if (targetMode === 'БК0011М' || targetMode === 'BK0011M' || targetMode === 'BK11M') targetMode = 'B11';
        else if (/AZБК|AZBK/i.test(targetMode) || targetMode.indexOf('AZ') >= 0) {
            targetMode = (targetMode.indexOf('10') >= 0 || targetMode.indexOf('0010') >= 0) ? 'AZ10' : 'AZ11';
        }

        if (targetMode === 'FDD10') {
            startdisks(0, [], 1);
        } else if (targetMode === 'FDD11') {
            startdisks(1, [], 1);
        } else {
            self.base.configurePlatform(targetMode);
            self.cpu.reset();
            if (typeof updateAzbkDrivesUI === 'function') {
                updateAzbkDrivesUI();
            }
        }
        return targetMode;
    };
    
    return self;
})();

// =====================================================
// Global Variables (for backwards compatibility)
// Will be removed in future refactoring phases
// =====================================================

// Core emulator components (exposed globally for compatibility with existing code)
var base, cpu, dbg, bkkeys, keymap, joyMapper, gamepadHandler, fdc;

// UI state variables
var soundOn = 1;           // Sound enabled/disabled flag (1 = on by default)
var overJoystick = 0;      // Joystick mode enabled/disabled flag
var FullScreen = 0;        // Fullscreen mode state
var BK_autokeys = [];      // Auto-key sequence queue
var LOADDSK = [];          // Disk images loading queue
var Touch_Buttons = true;  // Touch interface buttons visibility
var saveLoadPaused = false; // Пауза эмуляции при сохранении/загрузке состояния

/**
 * Приостановить эмуляцию на время save/load
 */
function pauseEmulationForSaveLoad() {
    saveLoadPaused = true;
}

/**
 * Возобновить эмуляцию после save/load
 */
function resumeEmulationAfterSaveLoad() {
    saveLoadPaused = false;
}

// On-screen keyboard state (SVG Bk0011m_kbd_compact.svg)
var kbhnt = {
    cur: true,  // Видима по умолчанию
    html: '<img id="kbd-svg" src="content/Bk0011m_kbd_compact.svg" alt="Клавиатура БК-0011М">' +
          '<div id="kboverlay"></div>'
};

// Длительность вспышки нажатия клавиши (мс)
var KEY_FLASH_DURATION = 800;

// =====================================================
// Utility Functions
// =====================================================

/**
 * Get element by ID (shorthand helper)
 * @param {string} id - Element ID
 * @returns {HTMLElement|null} DOM element
 */
function GE(id) {
    return document.getElementById(id);
}

/**
 * Get current window dimensions
 * @returns {{width: number, height: number}} Window dimensions
 */
function winWiHi() {
    return {
        width: window.innerWidth || 
               document.documentElement.clientWidth || 
               document.body.clientWidth,
        height: window.innerHeight || 
                document.documentElement.clientHeight || 
                document.body.clientHeight
    };
}

// Store initial window dimensions
var WindoW = winWiHi();

// =====================================================
// BK Auto-keys (for tape loading simulation)
// =====================================================

// Коэффициент ускорения эмулятора во время автозапуска/ввода имени программы
var AUTOSTART_SPEED_FACTOR = 4;
var _autoSpeedMultiplier = 1;
var _isAutostarting = false;
var _autostartSafetyTimer = null;

// Длительность нажатия и паузы между клавишами при ускоренном автозапуске (мс)
var AUTO_KEY_PRESS_FAST = 80;
var AUTO_KEY_DELAY_FAST = 40;

/**
 * Получить чистое имя программы для ввода в Монитор БК (без пути, без .BIN, заглавными, до 16 симв.)
 * @param {string} [filename] - Исходное имя файла или путь
 * @returns {string} Имя программы для БК
 */
function getTapeProgramName(filename) {
    var raw = filename || (base && base.FakeTape && base.FakeTape.filename) || (typeof Gbin !== 'undefined' && Gbin.name) || "";
    raw = raw.split('?')[0].split('#')[0];
    var baseName = raw.replace(/^.*[\\\/]/, '');
    baseName = baseName.replace(/\.(bin|cod|foc|zip)$/i, '');
    // Оставляем только допустимые для ввода символы (латиница, цифры, _, -, .)
    baseName = baseName.replace(/[^A-Za-z0-9_\-\.]/g, '');
    baseName = baseName.toUpperCase();
    if (baseName.length > 16) {
        baseName = baseName.substring(0, 16);
    }
    if (!baseName.length) {
        baseName = "M";
    }
    return baseName;
}

/**
 * Преобразовать строку в массив ASCII-кодов клавиш БК
 * @param {string} str - Строка текста
 * @returns {Array<number>} Массив кодов
 */
function stringToKeyCodes(str) {
    var codes = [];
    for (var i = 0; i < str.length; i++) {
        codes.push(str.charCodeAt(i));
    }
    return codes;
}

/**
 * Запуск автозагрузки с ускорением в 4 раза на время сброса и набора команды
 * @param {number} tapeType
 * @param {string} [filename]
 */
function startAutostart(tapeType, filename) {
    _isAutostarting = true;
    _autoSpeedMultiplier = AUTOSTART_SPEED_FACTOR;
    
    if (_autostartSafetyTimer) {
        clearTimeout(_autostartSafetyTimer);
    }
    // Защитный таймаут на случай непредвиденных сбоев (возврат к нормальной скорости через 12 сек)
    _autostartSafetyTimer = setTimeout(function() {
        finishAutostart();
    }, 12000);

    var delay = Math.round(TAPE_START_DELAY / AUTOSTART_SPEED_FACTOR);
    setTimeout(function() {
        BK_starttape(tapeType, filename);
    }, delay);
}

/**
 * Завершить ускоренный автозапуск, восстановить нормальную скорость 1x и гарантированно отпустить все клавиши
 */
function finishAutostart() {
    if (_autostartSafetyTimer) {
        clearTimeout(_autostartSafetyTimer);
        _autostartSafetyTimer = null;
    }
    _isAutostarting = false;
    _autoSpeedMultiplier = 1;
    
    // Гарантированный сброс признака нажатой клавиши в системе и клавиатуре
    if (typeof base !== 'undefined' && base) {
        if (base.keyboard_setKeyDown) {
            base.keyboard_setKeyDown(false);
        }
        if (base.keyboard_setClearOnRead) {
            base.keyboard_setClearOnRead(false);
        }
        if (base.FakeTape) {
            base.FakeTape.startAddr = 0;
        }
    }
    if (typeof keymap !== 'undefined' && keymap) {
        keymap.key_byCodeRelease(10);
        keymap.key_byCodeRelease(-1);
    }
    BK_autokeys = [];
}

/**
 * Process auto-key sequence for tape loading
 * @param {boolean} pop - If true, remove first key from queue
 */
function BKautokeys(pop) {
    var keyQueue = BK_autokeys;
    
    if (pop) {
        keyQueue.shift();
        if (_isAutostarting && keyQueue.length === 0) {
            // Очередь опустела, даём короткую паузу Монитору на переход и завершаем автозапуск
            setTimeout(function() {
                finishAutostart();
            }, 100);
        }
    } else if (keyQueue.length && keyQueue[0]) {
        var keyCode = keyQueue[0];
        // Если это последняя клавиша в очереди (Enter перед запуском программы)
        if (_isAutostarting && keyQueue.length === 1 && keyCode === ENTER_KEY_CODE) {
            if (base && base.keyboard_setClearOnRead) {
                base.keyboard_setClearOnRead(true);
            }
        }
        pushKey(keyCode);
        keyQueue[0] = 0;
    }
}

/**
 * Start tape loading sequence
 * @param {number} tapeType - 1 for BIN binary, 2 for COD basic text, 3 for FOCAL binary, 4 for BASIC binary, 5 for 11M BIN
 * @param {string} [filename] - Optional filename to type instead of generic "m"
 */
function BK_starttape(tapeType, filename) {
    var progName = getTapeProgramName(filename);
    var nameCodes = stringToKeyCodes(progName);

    switch (tapeType) {
        case 1: // BIN binary file (BK-0010): "mo\nm\n" + progName + "\ns\n"
            BK_autokeys = [109, 111, 10, 109, 10].concat(nameCodes, [10, 115, 10]);
            break;
        case 2: // COD basic text for interpreter: 'cload"' + progName + '",r\n'
            BK_autokeys = stringToKeyCodes('cload"' + progName + '",r\n');
            break;
        case 3: // FOCAL binary file: "L\nG\n" + progName + "\nG\n"
            BK_autokeys = [76, 25, 71, 25].concat(nameCodes, [10, 71, 10]);
            break;
        case 4: // BASIC binary file: 'bload"' + progName + '",r\nrun\n'
            BK_autokeys = stringToKeyCodes('bload"' + progName + '",r\nrun\n');
            break;
        case 5: // BK-0011M binary file: "mo\nL" + progName + "\nG"
            BK_autokeys = [109, 111, 10, 76].concat(nameCodes, [10, 71]);
            break;
    }
}

// =====================================================
// Main Loop
// =====================================================

// Constants for timing
var INIT_RETRY_DELAY = 999;  // ms to wait before retrying initialization
var FRAME_DELAY_CALC = 1000; // ms divisor for FPS calculation

/**
 * Initialize FPS counter and start main emulation loop
 * Waits for drawing system to be ready before starting
 */
function FPSinit() {
    if (base.DRAW()) {
        FPSloop();
        BK_speed.initTicker();
    } else {
        // Drawing not ready yet, retry later
        setTimeout(FPSinit, INIT_RETRY_DELAY);
    }
}

// Event mask flags for special keys
var EVENT_NMI = 1;           // Bit 0: NMI (Non-Maskable Interrupt)
var EVENT_CYCLE_VIDEO = 2;   // Bit 1: Cycle video modes
var EVENT_RESET = 4;         // Bit 2: Reset CPU
var SPACE_KEY_CODE = 32;     // Space key interrupts auto-keys

/**
 * Check if debugger should break
 * @returns {boolean} True if should break
 */
function shouldDebuggerBreak() {
    if (dbg.step) return true;
    var pc = cpu.regs[7] & 0xFFFF;
    if (dbg.bp && pc === dbg.bp) return true;
    if (dbg.breakpoints_set && dbg.breakpoints_set[pc]) return true;
    return false;
}

/**
 * Check if waiting for disk to be loaded
 * @returns {boolean} True if waiting for disk
 */
function isWaitingForDisk() {
    return LOADDSK.length > 0;
}

/**
 * Process keyboard input and events
 */
function processKeyboardInput() {
    var key = keymap.pollKey();
    
    // Space key cancels auto-key sequence
    if (key === SPACE_KEY_CODE && (_isAutostarting || BK_autokeys.length)) {
        finishAutostart();
    }
    
    // Send key to emulator
    if (key > -1) {
        base.keyboard_punch(key);
        base.keyboard_setKeyDown(true);
    } else {
        base.keyboard_setKeyDown(keymap.pollKeyHold());
    }
    
    return keymap.pollEvents();
}

/**
 * Process special keyboard events (NMI, video mode, reset)
 * @param {number} eventMask - Bitmask of events
 */
function processSpecialEvents(eventMask) {
    if (eventMask & EVENT_NMI) {
        cpu.nmi();
    }
    if (eventMask & EVENT_CYCLE_VIDEO) {
        base.cycleVideomodes();
    }
    if (eventMask & EVENT_RESET) {
        cpu.reset();
    }
}

/**
 * Execute CPU instructions for one frame
 */
function executeCPUFrame() {
    var vsyncPeriod = (base.getVsyncPeriod ? base.getVsyncPeriod() : (BK_speed.mhz ? Math.round(BK_speed.mhz / 50) : 80000));
    var targetCycles = cpu.Cycles + vsyncPeriod;
    
    // Автосинхронизация кадрового прерывания при первом запуске, сбросе CPU или рассинхронизации (> 2 периодов)
    if (!base.nextIrqCycle || base.nextIrqCycle < cpu.Cycles || base.nextIrqCycle > targetCycles + vsyncPeriod) {
        base.nextIrqCycle = cpu.Cycles + vsyncPeriod;
        base.startVideoFrame(cpu.Cycles);
    }
    
    while (cpu.Cycles < targetCycles) {
        // Кадровое прерывание 50 Гц (срабатывает строго по тактам развёртки)
        while (cpu.Cycles >= base.nextIrqCycle) {
            base.endVideoFrame();
            base.updCanvas();
            base.irq();
            base.nextIrqCycle += vsyncPeriod;
            base.startVideoFrame(base.nextIrqCycle - vsyncPeriod);
        }

        cpu.exec_insn();
        
        // Check for debugger breakpoint
        if (shouldDebuggerBreak()) {
            dbg.bp = 0;
            dbg.step = 0;
            dbg.show();
            if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
                window.parent.postMessage({
                    type: 'DEBUG_BREAK',
                    pc: cpu.regs[7] & 0xFFFF
                }, '*');
            }
            break;
        }
        
        // Handle tape loading if prepared or waiting for overlay
        if (base.FakeTape.prep || (base.hasTapeOverlays && base.hasTapeOverlays())) {
            base.TapeBinLoader();
        }
    }

    // Проверка прерывания для инструкций, завершивших фрейм на границе targetCycles
    while (cpu.Cycles >= base.nextIrqCycle) {
        base.endVideoFrame();
        base.updCanvas();
        base.irq();
        base.nextIrqCycle += vsyncPeriod;
        base.startVideoFrame(base.nextIrqCycle - vsyncPeriod);
    }
}

// Целевое время следующего кадра для удержания точных 50.0 FPS без накопления дрейфа
var _nextFrameTime = 0;

/**
 * Main emulation loop - processes one frame of emulation
 * @param {boolean} onetime - If true, run only once without scheduling next iteration
 */
function FPSloop(onetime) {
    // Skip if debugger is active or save/load in progress
    if (!dbg.active && !saveLoadPaused) {
        // Run if one-time mode or animation not active
        if (onetime || !BK_speed.anim) {
            // Check if not waiting for disk
            if (!isWaitingForDisk()) {
                var steps = _autoSpeedMultiplier || 1;
                for (var s = 0; s < steps; s++) {
                    // Execute CPU instructions
                    executeCPUFrame();
                    
                    // Если процессор перешёл на адрес старта программы - мгновенно завершаем автозапуск
                    if (_isAutostarting && base.FakeTape && base.FakeTape.startAddr && cpu.regs[7] === base.FakeTape.startAddr) {
                        finishAutostart();
                    }
                    
                    // Process audio on last sub-frame (or every frame at 1x)
                    if (s === steps - 1) {
                        base.sound_push();
                    }
                    
                    // Update speed counter
                    BK_speed.count();
                    
                    // Prevent cycle counter overflow
                    base.minimizeCycles();
                    
                    // Poll modern gamepad controller & numpad joystick
                    var gamepadPortMask = gamepadHandler ? gamepadHandler.poll(keymap, base, joyMapper) : 0;
                    
                    // Handle keyboard input
                    var eventMask = processKeyboardInput();
                    
                    // Process special events (NMI, video mode, reset)
                    processSpecialEvents(eventMask);
                    
                    // Update joystick state (combine gamepad port mask with numpad fallback)
                    var numpadJoyMask = joyMapper ? joyMapper.getJoystickState() : 0;
                    base.joystick_setState(gamepadPortMask | numpadJoyMask);
                    
                    // Process auto-keys if no special events
                    if (eventMask <= 0) {
                        BKautokeys(0);
                    }
                    
                    // Если автозапуск завершился посреди подкадров - возвращаемся к 1x
                    if (steps > 1 && !_isAutostarting) {
                        break;
                    }
                }
            }
        }
    }
    
    // Планирование следующего кадра с самокоррекцией фазы (компенсирует джиттер setTimeout)
    if (!onetime) {
        var now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
        var frameInterval = (FRAME_DELAY_CALC / BK_speed.fps);
        if (!_nextFrameTime || now > _nextFrameTime + 200 || now < _nextFrameTime - 200) {
            _nextFrameTime = now + frameInterval;
        }
        var frameDelay = Math.max(0, Math.round(_nextFrameTime - now));
        _nextFrameTime += frameInterval;
        setTimeout(FPSloop, frameDelay);
    }
}

// =====================================================
// File Loading Handlers
// =====================================================

// File type constants
var FILE_EXT = {
    ROM: ".ROM",
    BIN: ".BIN",
    COD: ".COD",
    IMG: ".IMG",
    BKD: ".BKD",
    DSK: ".DSK",
    FOC: ".FOC",
    HDS: ".HDS",
    HDI: ".HDI"
};

// Tape loading delay (ms) — минимальная пауза после reset, чтобы БК успел перейти в режим ввода
var TAPE_START_DELAY = 4000;

/**
 * Check if filename has specific extension
 * @param {string} filename - Filename to check
 * @param {string} extension - Extension to look for
 * @returns {boolean} True if file has extension
 */
function hasExtension(filename, extension) {
    return filename.toUpperCase().indexOf(extension) > 0;
}

/**
 * Prepare tape loading
 * @param {string} filename - Tape filename
 * @param {Array} bytes - Tape data
 */
function prepareTapeLoad(filename, bytes) {
    var tape = base.FakeTape;
    tape.prep = true;
    tape.filename = filename;
    tape.bytes = bytes;
    tape.archiveFiles = Gbin.archiveFiles || {};
    tape.archiveList = Gbin.archiveList || [];
    tape.tapeIndex = 0;
}

/**
 * Handle ROM file loading
 * @param {string} filename - ROM filename
 * @param {Array} bytes - ROM data
 */
function handleROMFile(filename, bytes) {
    base.loadROM(filename, bytes);
}

/**
 * Handle BIN binary file loading
 * @param {string} filename - BIN filename
 * @param {Array} bytes - BIN data
 */
function handleBINFile(filename, bytes) {
    // Проверяем, является ли это платформой AZBK
    var isAZBKPlatform = (base && base.isAZBK && base.azbkController) ||
        (typeof Gbin !== 'undefined' && Gbin.platform && (/AZБК|AZBK/i.test(Gbin.platform) || Gbin.platform.indexOf('AZ') >= 0));

    if (isAZBKPlatform) {
        var is10 = Gbin && Gbin.platform && (Gbin.platform.indexOf('10') >= 0 || Gbin.platform.indexOf('0010') >= 0);
        var targetBoot = is10 ? 'AZ10' : 'AZ11';
        base.configurePlatform(targetBoot);
        var soundCardEl = GE("soundcard");
        if (soundCardEl && soundOn) {
            soundCardEl.value = "azbk";
            updateSoundCardSelector(true);
        }
        var userbootEl = GE(UI_ELEMENTS.USERBOOT);
        if (userbootEl) {
            userbootEl.value = targetBoot;
            userbootEl.style.visibility = 'visible';
            try {
                localStorage.setItem('bk_userboot', targetBoot);
            } catch (e) {}
        }
        if (typeof updateAzbkDrivesUI === 'function') updateAzbkDrivesUI();
        cpu.reset();
        // Прямая загрузка BIN в память AZBK с автозапуском
        base.directLoadBIN(bytes, undefined, true);
        return;
    }

    // Проверяем, является ли это файлом для ФОКАЛА
    var isFocalPlatform = Gbin.platform && Gbin.platform.indexOf('ФОКАЛ') >= 0;

    // Проверяем, является ли это файлом для БЕЙСИК
    var isBasicPlatform = Gbin.platform && Gbin.platform.indexOf('БЕЙСИК') >= 0;

    // Проверяем, является ли это BIN файлом для БК-0011М
    var is11MBinFile = Gbin.platform && (Gbin.platform.indexOf('БК0011М') >= 0 || Gbin.platform.indexOf('БК-0011М') >= 0 || Gbin.platform.indexOf('BK0011M') >= 0 || Gbin.platform.indexOf('BK-0011M') >= 0 || Gbin.platform.indexOf('11') >= 0);

    if (isFocalPlatform) {
        // Для БК0010 ФОКАЛ - устанавливаем режим ФОКАЛА и запускаем как ФОКАЛ-бинарник
        base.setFOCAL10Model();
        cpu.reset();
        prepareTapeLoad(filename, bytes);
        startAutostart(3, filename);
    } else if (isBasicPlatform) { 
        prepareTapeLoad(filename, bytes);
        startAutostart(4, filename);
    } else if (is11MBinFile) { 
        base.setBASIC11Model();
        cpu.reset();
        prepareTapeLoad(filename, bytes);
        startAutostart(5, filename);
    } else {
        // Обычная обработка BIN файла
        cpu.reset();
        prepareTapeLoad(filename, bytes);
        startAutostart(1, filename);
    }
}

/**
 * Handle FOCAL file loading (.foc or no extension)
 * @param {string} filename - FOCAL filename
 * @param {Array} bytes - FOCAL data
 */
function handleFocalFile(filename, bytes) {
    // Устанавливаем режим ФОКАЛА
    base.setFOCAL10Model();
    cpu.reset();
    prepareTapeLoad(filename, bytes);
    startAutostart(3, filename);
}

/**
 * Handle COD BASIC text file loading
 * @param {string} filename - COD filename
 * @param {Array} bytes - COD data
 */
function handleCODFile(filename, bytes) {
    prepareTapeLoad(filename, bytes);
    startAutostart(2, filename);
}

/**
 * Handle disk image file loading
 * @param {string} filename - Disk image filename
 * @param {Array} bytes - Disk image data
 */
function handleDiskFile(filename, bytes) {
    // Поддержка AZBK: монтирование образа в виртуальный привод D0
    var isAZBKPlatform = (base && base.isAZBK && base.azbkController) ||
        (typeof Gbin !== 'undefined' && Gbin.platform && (/AZБК|AZBK/i.test(Gbin.platform) || Gbin.platform.indexOf('AZ') >= 0));

    if (isAZBKPlatform) {
        var is10 = Gbin && Gbin.platform && (Gbin.platform.indexOf('10') >= 0 || Gbin.platform.indexOf('0010') >= 0);
        var targetBoot = is10 ? 'AZ10' : 'AZ11';
        if (!base.isAZBK || !base.azbkController) {
            base.configurePlatform(targetBoot);
        }
        var soundCardEl = GE("soundcard");
        if (soundCardEl && soundOn) {
            soundCardEl.value = "azbk";
            updateSoundCardSelector(true);
        }
        var userbootEl = GE(UI_ELEMENTS.USERBOOT);
        if (userbootEl) {
            userbootEl.value = targetBoot;
            userbootEl.style.visibility = 'visible';
            try {
                localStorage.setItem('bk_userboot', targetBoot);
            } catch (e) {}
        }
        base.azbkController.attachDisk(0, filename, bytes);
        if (typeof updateAzbkDrivesUI === 'function') updateAzbkDrivesUI();
        if (typeof updateTopControlsUI === 'function') updateTopControlsUI();
        cpu.reset();
        return;
    }

    var isFirstDrive = (fdc.drives.length === 0);
    
    // Проверяем, является ли диском для БК-0011М/БК-0010 с СМК512
    var isSMK512 = Gbin.platform && (/SMK|СМК/i.test(Gbin.platform));
    if (isSMK512) {
        var is10 = (Gbin.platform.indexOf('10') >= 0 || Gbin.platform.indexOf('0010') >= 0);
        base.setSMK512Model(!is10);
    } else {
        // Enable FDD if not already enabled
        if (!base.dsks) {
            base.setFDD11Model();
        }
    }
    
    // Add disk to drive
    fdc.addDisk(filename, bytes);
    
    // Reset if this is the first drive
    if (isFirstDrive) {
        cpu.reset();
    }
    
    // Load next disk if queued
    if (LOADDSK.length > 1) {
        LOADDSK = LOADDSK.slice(1);
        GoDisks();
    } else {
        LOADDSK = [];
    }
}

/**
 * Handle HDD image file loading (.HDS, .HDI)
 * @param {string} filename - HDD image filename
 * @param {Array} bytes - HDD image data
 */
function handleHddFile(filename, bytes) {
    var isAZBKPlatform = (base && base.isAZBK && base.azbkController) ||
        (typeof Gbin !== 'undefined' && Gbin.platform && (/AZБК|AZBK/i.test(Gbin.platform) || Gbin.platform.indexOf('AZ') >= 0));

    if (isAZBKPlatform) {
        var is10 = Gbin && Gbin.platform && (Gbin.platform.indexOf('10') >= 0 || Gbin.platform.indexOf('0010') >= 0);
        var targetBoot = is10 ? 'AZ10' : 'AZ11';
        if (!base.isAZBK || !base.azbkController) {
            base.configurePlatform(targetBoot);
        }
        var soundCardEl = GE("soundcard");
        if (soundCardEl && soundOn) {
            soundCardEl.value = "azbk";
            updateSoundCardSelector(true);
        }
        var userbootEl = GE(UI_ELEMENTS.USERBOOT);
        if (userbootEl) {
            userbootEl.value = targetBoot;
            userbootEl.style.visibility = 'visible';
            try {
                localStorage.setItem('bk_userboot', targetBoot);
            } catch (e) {}
        }
        base.azbkController.attachDisk(0, filename, bytes);
        if (typeof updateAzbkDrivesUI === 'function') updateAzbkDrivesUI();
        if (typeof updateTopControlsUI === 'function') updateTopControlsUI();
        cpu.reset();
        return;
    }

    // Контроллер СМК-512 (SMK10 / SMK11)
    var is10 = (typeof Gbin !== 'undefined' && Gbin.platform && (Gbin.platform.indexOf('10') >= 0 || Gbin.platform.indexOf('0010') >= 0)) ||
        (base && !base.isM());
    var targetBoot = is10 ? 'SMK10' : 'SMK11';

    base.configurePlatform(targetBoot);

    var userbootEl = GE(UI_ELEMENTS.USERBOOT);
    if (userbootEl) {
        userbootEl.value = targetBoot;
        userbootEl.style.visibility = 'visible';
        try {
            localStorage.setItem('bk_userboot', targetBoot);
        } catch (e) {}
    }

    if (base.smkIde) {
        base.smkIde.attachImage(filename, bytes);
    }
    cpu.reset();
}

/**
 * Main file loading callback
 * Called by Gbin when file is loaded
 * @param {string} filename - Loaded filename
 * @param {Array} bytes - File data
 */
Gbin.onGot = function(filename, bytes) {
    if (hasExtension(filename, FILE_EXT.ROM)) {
        handleROMFile(filename, bytes);
    }
    
    if (hasExtension(filename, FILE_EXT.BIN)) {
        handleBINFile(filename, bytes);
    }
    
    if (hasExtension(filename, FILE_EXT.COD)) {
        handleCODFile(filename, bytes);
    }
    
    if (hasExtension(filename, FILE_EXT.FOC)) {
        handleFocalFile(filename, bytes);
    }
    
    if (hasExtension(filename, FILE_EXT.IMG) || hasExtension(filename, FILE_EXT.BKD) || hasExtension(filename, FILE_EXT.DSK)) {
        handleDiskFile(filename, bytes);
    }

    if (hasExtension(filename, FILE_EXT.HDS) || hasExtension(filename, FILE_EXT.HDI)) {
        handleHddFile(filename, bytes);
    }
    
    // Обработка файлов без расширения для платформы ФОКАЛ
    var isFocalPlatform = Gbin.platform && Gbin.platform.indexOf('ФОКАЛ') >= 0;
    var hasNoExtension = filename.indexOf('.') < 0 || filename.lastIndexOf('.') < filename.lastIndexOf('/');
    if (isFocalPlatform && hasNoExtension) {
        handleFocalFile(filename, bytes);
    }
};

// =====================================================
// Keyboard Event Handler
// =====================================================

// Keyboard key codes
var KEY_CODES = {
    F7: 118,      // Debug: Step
    F8: 119,      // Debug: Step Over
    F10: 121,     // Debug: Run
    F11: 122,     // Debug: Show/Hide
    ENTER: 13,    // Fullscreen toggle
    L: 76         // Cheat: Lives finder
};

/**
 * Handle debugger keyboard shortcuts
 * @param {KeyboardEvent} e - Keyboard event
 * @returns {boolean} True if debug key was handled
 */
function handleDebugKeys(e) {
    if (e.type !== "keydown") {
        return false;
    }
    
    var handled = false;
    
    if (e.keyCode === KEY_CODES.F10 && dbg.active) {
        dbg.Run();
        handled = true;
    }
    
    if (e.keyCode === KEY_CODES.F7 && dbg.active) {
        dbg.Step();
        handled = true;
    }
    
    if (e.keyCode === KEY_CODES.F8 && dbg.active) {
        dbg.StepOver();
        handled = true;
    }
    
    if (e.keyCode === KEY_CODES.F11 && !dbg.active) {
        dbg.show();
        handled = true;
    }
    
    return handled;
}

/**
 * Handle cheat and special function keys
 * @param {KeyboardEvent} e - Keyboard event
 */
function handleSpecialKeys(e) {
    if (e.type !== "keydown") {
        return;
    }
    
    // Ctrl+L: Lives finder cheat
    if (e.keyCode === KEY_CODES.L && e.ctrlKey) {
        cheatings.livesfinder();
    }
    
    // Ctrl/Alt+Enter: Toggle fullscreen
    if (e.keyCode === KEY_CODES.ENTER && (e.altKey || e.ctrlKey)) {
        FullScreen = 1;
    }

    // Alt+D: Переключение диагностического OSD режима экрана
    if ((e.keyCode === 68 || e.code === 'KeyD') && e.altKey) {
        toggleDisplayDebug();
    }
}

/**
 * Main keyboard event handler
 * @param {KeyboardEvent} e - Keyboard event
 */
function keyact(e) {
    // Try to handle debug keys first
    var debugKeyHandled = handleDebugKeys(e);
    
    if (!debugKeyHandled) {
        // Apply joystick mode substitution if enabled
        if (overJoystick) {
            e.keyCode = e.which = joyMapper.keysubstit(e.keyCode || e.which);
        }
        
        // Pass key events to key mapper
        if (e.type === "keydown") {
            keymap.keyHit(e);
        }
        if (e.type === "keyup") {
            keymap.keyRelease(e);
        }
        
        // Handle special keys (cheats, fullscreen)
        handleSpecialKeys(e);
    }
    
    // Prevent default browser action for emulator keys
    if (!dbg.active || debugKeyHandled) {
        e.preventDefault();
        e.stopPropagation();
    }
}

// =====================================================
// Key Push/Pop Functions (для симуляции нажатий клавиш)
// =====================================================

// Special key codes
var NMI_KEY_CODE = 1000;       // Pseudo-key for triggering NMI
var ENTER_KEY_CODE = 10;       // Enter key code
var KEY_PRESS_DURATION = 450;  // Duration to hold key (ms)
var AUTO_KEY_DELAY = 200;      // Delay before processing next auto-key (ms)

/**
 * Simulate key press (used by touch interface and auto-keys)
 * @param {number} keyCode - BK key code to press
 * @param {boolean} hold - If true, don't auto-release (for touch mode)
 */
function pushKey(keyCode, hold) {
    // Special code for NMI trigger
    if (keyCode === NMI_KEY_CODE) {
        cpu.nmi();
        return;
    }
    
    // Handle joystick mode key substitution
    if (overJoystick && keyCode !== ENTER_KEY_CODE) {
        // Create synthetic keyboard event
        EVENT.type = "keydown";
        EVENT.keyCode = EVENT.which = joyMapper.bk2asc(keyCode);
        EVENT.location = 3;
        keyact(EVENT);
    } else {
        // Normal key press
        keymap.key_byCodeHit(keyCode);
    }
    
    // Auto-release key after delay (unless hold is requested)
    if (!hold) {
        var duration = _isAutostarting ? AUTO_KEY_PRESS_FAST : KEY_PRESS_DURATION;
        setTimeout(function() { 
            popKey(keyCode); 
        }, duration);
    }
}

/**
 * Simulate key release
 * @param {number} keyCode - BK key code to release
 */
function popKey(keyCode) {
    // Handle joystick mode key release
    if (overJoystick && keyCode !== ENTER_KEY_CODE) {
        // Create synthetic keyboard event
        EVENT.type = "keyup";
        EVENT.keyCode = EVENT.which = joyMapper.bk2asc(keyCode);
        EVENT.location = 3;
        keyact(EVENT);
    } else {
        // Normal key release
        keymap.key_byCodeRelease(keyCode);
        
        // Process next auto-key after delay
        var delay = _isAutostarting ? AUTO_KEY_DELAY_FAST : AUTO_KEY_DELAY;
        setTimeout(function() { 
            BKautokeys(1); 
        }, delay);
    }
}

// =====================================================
// User Interface Functions
// =====================================================

// UI element IDs
var UI_ELEMENTS = {
    KEYBOARD_BTN: "kbrd",
    KEYBOARD_IMG: "kbimage",
    PC_ADDR: "PCaddr",
    CANVAS: "BK_canvas",
    OPTIONS: "options",
    DROP_FILE: "dropfile",
    DEBUG_DIV: "debug_div",
    USERBOOT: "userboot"
};

// URL parameters
var URL_PARAMS = {
    GAME: 'game=',
    URL: 'URL='
};

var GAME_LOAD_DELAY = 2000;  // Delay before auto-loading game from URL (ms)

/**
 * Check if all required UI elements are loaded
 * @returns {boolean} True if all elements are ready
 */
function areUIElementsReady() {
    var requiredElements = [
        UI_ELEMENTS.KEYBOARD_BTN,
        UI_ELEMENTS.KEYBOARD_IMG,
        UI_ELEMENTS.PC_ADDR,
        UI_ELEMENTS.CANVAS,
        UI_ELEMENTS.OPTIONS,
        UI_ELEMENTS.DROP_FILE,
        UI_ELEMENTS.DEBUG_DIV
    ];
    
    for (var i = 0; i < requiredElements.length; i++) {
        if (GE(requiredElements[i]) === null) {
            return false;
        }
    }
    
    return true;
}

/**
 * Setup keyboard image event listener
 */
function setupKeyboardListener() {
    var keyboardImg = GE(UI_ELEMENTS.KEYBOARD_IMG);
    var eventType = TOUCH_ ? "touchstart" : "mousedown";
    keyboardImg.addEventListener(eventType, kbPressed, false);
}

/**
 * Check and handle URL parameters
 */
function handleURLParameters() {
    // Auto-load game if specified in URL
    var gameParamIndex = href.indexOf(URL_PARAMS.GAME);
    if (gameParamIndex > 0) {
        var gameName = href.substr(gameParamIndex + URL_PARAMS.GAME.length);
        setTimeout(function() {
            userGames(gameName);
        }, GAME_LOAD_DELAY);
    }
    
    // Check for URL parameter to load file directly
    // This is handled by Gbin.autoInit() in BinaryLoader.js
    Gbin.autoInit();
    
    // Проверяем, была ли явно передана платформа AZBK в URL или Gbin.platform
    var isAZBKPlatform = typeof Gbin !== 'undefined' && Gbin.platform && 
        (/AZБК|AZBK/i.test(Gbin.platform) || Gbin.platform.indexOf('AZ') >= 0);

    if (isAZBKPlatform) {
        var is10 = (Gbin.platform.indexOf('10') >= 0 || Gbin.platform.indexOf('0010') >= 0);
        var targetBoot = is10 ? 'AZ10' : 'AZ11';
        base.configurePlatform(targetBoot);
        var soundCardElement = GE("soundcard");
        if (soundCardElement && soundOn) {
            soundCardElement.value = "azbk";
            updateSoundCardSelector(true);
        }
        cpu.reset();
        var userbootElement = GE(UI_ELEMENTS.USERBOOT);
        if (userbootElement) {
            userbootElement.value = targetBoot;
            userbootElement.style.visibility = 'visible';
            try {
                localStorage.setItem('bk_userboot', targetBoot);
            } catch (e) {}
        }
        if (typeof updateAzbkDrivesUI === 'function') {
            updateAzbkDrivesUI();
        }
        if (typeof updateTopControlsUI === 'function') {
            updateTopControlsUI();
        }
    } else if (typeof Gbin !== 'undefined' && Gbin.platform && (/SMK|СМК/i.test(Gbin.platform))) {
        var is10 = (Gbin.platform.indexOf('10') >= 0 || Gbin.platform.indexOf('0010') >= 0);
        var targetBoot = is10 ? 'SMK10' : 'SMK11';
        base.configurePlatform(targetBoot);
        cpu.reset();
        var userbootElement = GE(UI_ELEMENTS.USERBOOT);
        if (userbootElement) {
            userbootElement.value = targetBoot;
            userbootElement.style.visibility = 'visible';
            try {
                localStorage.setItem('bk_userboot', targetBoot);
            } catch (e) {}
        }
    } else {
        // Hide userboot selector if URL parameter is present for classic modes
        var urlParamIndex = href.indexOf(URL_PARAMS.URL);
        if (urlParamIndex > 0) {
            var userbootElement = GE(UI_ELEMENTS.USERBOOT);
            if (userbootElement) {
                userbootElement.style.visibility = 'hidden';
            }
        }
    }
}

/**
 * Отступы и рамка #dropfile плюс высота #filesloaded (для расчёта места под канвас).
 * @returns {{padX: number, padY: number, borderX: number, borderY: number, filesH: number}}
 */
function getDropfileChrome() {
    var drop = GE(UI_ELEMENTS.DROP_FILE);
    var chrome = { padX: 0, padY: 0, borderX: 0, borderY: 0, filesH: 0 };
    if (!drop) {
        return chrome;
    }

    var dropStyle = window.getComputedStyle(drop);
    chrome.padX = parseFloat(dropStyle.paddingLeft) + parseFloat(dropStyle.paddingRight);
    chrome.padY = parseFloat(dropStyle.paddingTop) + parseFloat(dropStyle.paddingBottom);
    chrome.borderX = parseFloat(dropStyle.borderLeftWidth) + parseFloat(dropStyle.borderRightWidth);
    chrome.borderY = parseFloat(dropStyle.borderTopWidth) + parseFloat(dropStyle.borderBottomWidth);

    var filesEl = document.getElementById("filesloaded");
    if (filesEl) {
        var filesStyle = window.getComputedStyle(filesEl);
        chrome.filesH = filesEl.offsetHeight +
            parseFloat(filesStyle.marginTop) + parseFloat(filesStyle.marginBottom);
    }
    return chrome;
}

/**
 * Диагностический OSD оверлей для разработчиков
 */
var _displayDebugOsdVisible = false;

function toggleDisplayDebug() {
    _displayDebugOsdVisible = !_displayDebugOsdVisible;
    var el = document.getElementById("display_debug_osd");
    if (el) {
        el.style.display = _displayDebugOsdVisible ? "block" : "none";
    }
    updateDisplayLayout();
    console.log('[BK Display Debug]', _displayDebugOsdVisible ? 'ВКЛ' : 'ВЫКЛ');
    return _displayDebugOsdVisible;
}
window.toggleDisplayDebug = toggleDisplayDebug;

function updateDisplayDebugOsd(res) {
    var el = document.getElementById("display_debug_osd");
    if (!el || !_displayDebugOsdVisible || !res) return;

    var modeLabel = (res.mode === 'pixel_perfect') ? 'Pixel Perfect' :
                    (res.mode === 'sharp_bilinear') ? 'GPU Sharp-Bilinear' : 'Nearest Fallback';

    var html = '<strong>BK Display Diagnostic</strong><br>' +
               'Viewport: ' + res.viewportWidth + '×' + res.viewportHeight + '<br>' +
               'Mode: ' + modeLabel + '<br>' +
               'Resolution: ' + res.targetWidth + '×' + res.targetHeight + '<br>' +
               'Scale: ' + res.scaleX + '× (X), ' + res.scaleY + '× (Y)<br>' +
               'Policy: ' + res.policy + '<br>' +
               'GPU Active: ' + (res.gpuActive ? 'YES' : 'NO') + '<br>' +
               'WebGL: ' + (res.webglSupported ? 'Supported' : 'Unavailable') + '<br>' +
               'Paddings: X=' + res.padX + 'px, Y=' + res.padY + 'px';

    if (res.candidate) {
        html += '<br>Candidate: ' + res.candidate.name;
    }
    el.innerHTML = html;
}

/**
 * Единая точка расчета и применения геометрии экрана и масштабирования.
 * Вызывается при загрузке, ресайзе, входе/выходе из полноэкранного режима
 * и смене настроек масштабирования (Scale Mode / GPU Sharp-Bilinear).
 */
function updateDisplayLayout() {
    var canvas = GE(UI_ELEMENTS.CANVAS);
    var drop = GE(UI_ELEMENTS.DROP_FILE);
    if (!canvas || !drop) return;

    var isFs = Boolean(getFullscreenElement());
    var viewportW, viewportH;
    var chrome = getDropfileChrome();

    if (isFs) {
        viewportW = window.innerWidth || screen.availWidth || 1024;
        viewportH = window.innerHeight || screen.availHeight || 768;
        drop.style.maxWidth = "none";
    } else if (typeof isEmbedded !== "undefined" && isEmbedded) {
        viewportW = 512;
        viewportH = 384;
        drop.style.maxWidth = "526px";
    } else {
        var screenW = window.innerWidth || document.documentElement.clientWidth || 1024;
        var screenH = window.innerHeight || document.documentElement.clientHeight || 768;
        var rect = drop.getBoundingClientRect();
        var bottomMargin = 16;
        
        viewportW = Math.max(320, screenW * 0.95 - chrome.padX - chrome.borderX);
        var maxCanvasH = screenH - rect.top - bottomMargin - chrome.filesH - chrome.padY - chrome.borderY;
        viewportH = Math.max(240, maxCanvasH);
    }

    var res;
    if (window.displayModeManager) {
        res = window.displayModeManager.resolve(viewportW, viewportH);
    } else {
        res = {
            mode: 'pixel_perfect',
            targetWidth: 1024,
            targetHeight: 768,
            scaleX: 2.0,
            scaleY: 3.0,
            viewportWidth: viewportW,
            viewportHeight: viewportH,
            padX: 0,
            padY: 0,
            gpuActive: false,
            webglSupported: true,
            policy: 'auto'
        };
    }

    if (window.displayRenderer && window.displayRenderer.isReady) {
        window.displayRenderer.setDisplaySize(res.targetWidth, res.targetHeight, res.mode, res);
    } else {
        canvas.width = res.targetWidth;
        canvas.height = res.targetHeight;
        canvas.style.width = res.targetWidth + "px";
        canvas.style.height = res.targetHeight + "px";
        canvas.style.aspectRatio = res.targetWidth + " / " + res.targetHeight;
        canvas.style.imageRendering = (res.mode === 'sharp_bilinear') ? 'auto' : 'pixelated';
    }

    canvas.style.maxWidth = isFs ? "none" : "100%";
    canvas.style.maxHeight = isFs ? "100%" : "none";
    canvas.style.margin = "auto";

    if (!isFs && (!isEmbedded || typeof isEmbedded === "undefined")) {
        drop.style.maxWidth = Math.round(res.targetWidth + chrome.padX + chrome.borderX) + "px";
    }

    syncVirtualKeyboardWidth();
    updateDisplayDebugOsd(res);
}

/**
 * Совместимость со старыми вызовами
 */
function syncCanvasDisplaySize() {
    updateDisplayLayout();
}

function resizeDropfile() {
    updateDisplayLayout();
}

/**
 * Ширина виртуальной клавиатуры = ширина #dropfile
 */
function syncVirtualKeyboardWidth() {
    var drop = GE(UI_ELEMENTS.DROP_FILE);
    var kbimage = GE(UI_ELEMENTS.KEYBOARD_IMG);
    if (!drop || !kbimage) {
        return;
    }
    var w = drop.clientWidth || drop.offsetWidth;
    if (w > 0) {
        kbimage.style.width = w + "px";
    }
}

/**
 * Обработчик выбора режима масштабирования из UI
 */
function updateDisplayScaleModeFromUI() {
    var sel = document.getElementById("display_scale_mode");
    if (!sel || !window.displayModeManager) return;
    window.displayModeManager.setPolicy(sel.value);
    updateDisplayLayout();
    if (base && typeof base.updCanvas === 'function') {
        base.updCanvas();
    }
    if (typeof updateTopControlsUI === 'function') {
        updateTopControlsUI();
    }
}
window.updateDisplayScaleModeFromUI = updateDisplayScaleModeFromUI;

/**
 * Обработчик переключения чекбокса GPU Sharp-Bilinear из UI
 */
function updateGpuScalingFromUI() {
    var chk = document.getElementById("gpu_sharp_bilinear");
    if (!chk || !window.displayModeManager) return;
    window.displayModeManager.setGpuSharpBilinear(chk.checked);
    updateDisplayLayout();
    if (base && typeof base.updCanvas === 'function') {
        base.updCanvas();
    }
}
window.updateGpuScalingFromUI = updateGpuScalingFromUI;

/**
 * Перестроить CRT-контролы: список эффектов (мультивыбор чекбоксов)
 * и группы параметров каждого включённого эффекта.
 * Вызывается также из translateEmulator при смене языка.
 */
function rebuildCRTControls() {
    var container = document.getElementById('crt_effects_container');
    var paramsContainer = document.getElementById('crt_params_container');
    if (!container || !paramsContainer || !window.CRTShaders) return;

    var mgr = window.displayModeManager;
    var enabled = (mgr && Array.isArray(mgr.crtEffects)) ? mgr.crtEffects : [];
    var isEn = (typeof localStorage !== 'undefined' && localStorage.getItem('siteLocale') === 'en');

    // Чекбоксы эффектов в порядке применения цепочки (CRTShaders.ORDER)
    var order = Array.isArray(window.CRTShaders.ORDER) ? window.CRTShaders.ORDER : Object.keys(window.CRTShaders.EFFECTS);
    container.innerHTML = '';
    for (var i = 0; i < order.length; i++) {
        var id = order[i];
        var effect = window.CRTShaders.EFFECTS[id];
        if (!effect) continue;

        var itemLabel = document.createElement('label');
        itemLabel.className = 'crt-effect-item';

        var checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = enabled.indexOf(id) !== -1;
        checkbox.addEventListener('change', (function (effectId) {
            return function () {
                updateCRTEffectToggle(effectId, this.checked);
            };
        })(id));

        var nameSpan = document.createElement('span');
        nameSpan.textContent = isEn ? effect.nameEn : effect.nameRu;

        itemLabel.appendChild(checkbox);
        itemLabel.appendChild(nameSpan);
        container.appendChild(itemLabel);
    }

    var note = document.getElementById('crt_sharp_ignored');
    if (note) note.style.display = enabled.length > 0 ? 'block' : 'none';

    // Кнопка 📺 подсвечивается при активных эффектах
    var crtBtn = document.getElementById('btn-top-crt');
    if (crtBtn) crtBtn.classList.toggle('crt-active', enabled.length > 0);

    // Группы параметров включённых эффектов (в порядке цепочки)
    paramsContainer.innerHTML = '';
    var anyParams = false;
    for (var j = 0; j < order.length; j++) {
        var effectId = order[j];
        if (enabled.indexOf(effectId) === -1) continue;
        var paramsMeta = (window.CRTShaders.PARAMS && window.CRTShaders.PARAMS[effectId]) || [];
        var floatParams = paramsMeta.filter(function (p) { return p.type !== 'bool'; });
        if (floatParams.length === 0) continue;
        anyParams = true;

        var group = document.createElement('div');
        group.className = 'crt-param-group';

        var groupTitle = document.createElement('div');
        groupTitle.className = 'crt-param-group-title';
        var effectMeta = window.CRTShaders.EFFECTS[effectId];
        groupTitle.textContent = isEn ? effectMeta.nameEn : effectMeta.nameRu;
        group.appendChild(groupTitle);

        var saved = (mgr && mgr.crtParams && mgr.crtParams[effectId]) || {};
        for (var k = 0; k < floatParams.length; k++) {
            var p = floatParams[k];

            var row = document.createElement('div');
            row.className = 'crt-param-row';

            var label = document.createElement('label');
            label.className = 'crt-param-label';
            label.setAttribute('for', 'crt_param_' + effectId + '_' + p.name);

            var labelName = document.createElement('span');
            labelName.textContent = isEn ? p.labelEn : p.labelRu;
            label.appendChild(labelName);

            var savedValue = saved[p.name];
            var value = (savedValue === undefined || savedValue === null) ? p.def : savedValue;
            var input;

            if (p.type === 'enum') {
                // Перечислимый параметр (например, тип маски) — выпадающий список с названиями
                input = document.createElement('select');
                input.className = 'crt-select';
                input.id = 'crt_param_' + effectId + '_' + p.name;
                var opts = p.options || [];
                for (var o = 0; o < opts.length; o++) {
                    var option = document.createElement('option');
                    option.value = String(opts[o].v);
                    option.textContent = isEn ? opts[o].en : opts[o].ru;
                    input.appendChild(option);
                }
                input.value = String(value);
                var enumHandler = (function (pid, pname) {
                    return function () {
                        var m = window.displayModeManager;
                        if (m) m.setCRTParam(pid, pname, Number(this.value));
                    };
                })(effectId, p.name);
                input.addEventListener('change', enumHandler);
            } else {
                var valueSpan = document.createElement('span');
                valueSpan.className = 'crt-param-value';
                valueSpan.id = 'crt_param_value_' + effectId + '_' + p.name;
                valueSpan.textContent = String(value);
                label.appendChild(valueSpan);

                input = document.createElement('input');
                input.type = 'range';
                input.id = 'crt_param_' + effectId + '_' + p.name;
                input.className = 'crt-slider';
                input.min = String(p.min);
                input.max = String(p.max);
                input.step = String(p.step);
                input.value = String(value);
                var handler = (function (pid, pname, span) {
                    return function () {
                        var v = Number(this.value);
                        if (span) span.textContent = String(v);
                        var m = window.displayModeManager;
                        if (m) m.setCRTParam(pid, pname, v);
                    };
                })(effectId, p.name, valueSpan);
                input.addEventListener('input', handler);
                input.addEventListener('change', handler);
            }

            row.appendChild(label);
            row.appendChild(input);
            group.appendChild(row);
        }

        paramsContainer.appendChild(group);
    }

    paramsContainer.style.display = anyParams ? 'block' : 'none';
}

/**
 * Переключить CRT-эффект в списке (мультивыбор; размер канваса не пересчитываем)
 */
function updateCRTEffectToggle(effectId, checked) {
    var mgr = window.displayModeManager;
    if (!mgr) return;
    var list = Array.isArray(mgr.crtEffects) ? mgr.crtEffects.slice() : [];
    var idx = list.indexOf(effectId);
    if (checked && idx === -1) list.push(effectId);
    if (!checked && idx !== -1) list.splice(idx, 1);
    mgr.setCRTEffects(list);
    rebuildCRTControls();
    if (base && typeof base.updCanvas === 'function') {
        base.updCanvas();
    }
}
window.updateCRTEffectToggle = updateCRTEffectToggle;

/**
 * Открыть/закрыть модальное окно CRT-настроек (кнопка 📺)
 */
function toggleCRTModal() {
    var overlay = document.getElementById('crt-modal-overlay');
    if (!overlay) return;
    if (!overlay.__crtClickAttached) {
        overlay.__crtClickAttached = true;
        overlay.addEventListener('click', function (e) {
            if (e.target === overlay) closeCRTModal();
        });
    }
    var isOpen = overlay.style.display !== 'none';
    overlay.style.display = isOpen ? 'none' : 'flex';
    if (!isOpen) {
        // пересобрать контролы при открытии (актуальные значения/язык)
        rebuildCRTControls();
    }
}
window.toggleCRTModal = toggleCRTModal;

/**
 * Закрыть модальное окно CRT-настроек
 */
function closeCRTModal() {
    var overlay = document.getElementById('crt-modal-overlay');
    if (overlay) overlay.style.display = 'none';
}
window.closeCRTModal = closeCRTModal;

// Закрытие модального окна по Esc (подложка - в toggleCRTModal)
document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
        var ov = document.getElementById('crt-modal-overlay');
        if (ov && ov.style.display !== 'none') closeCRTModal();
    }
});

/**
 * Инициализация CRT-контролов
 */
function initCRTControls() {
    if (!window.displayModeManager || !window.CRTShaders) return;
    rebuildCRTControls();
    if (!window.displayModeManager.webglSupported) {
        var container = document.getElementById('crt_effects_container');
        if (container) {
            var boxes = container.querySelectorAll('input[type="checkbox"]');
            for (var i = 0; i < boxes.length; i++) boxes[i].disabled = true;
            container.title = 'CRT-эффекты недоступны (WebGL2 не поддерживается)';
        }
    }
}
// Повторная попытка инициализации CRT-контролов после load: если loaded()
// отработал раньше или initCRTControls не вызвался — опции появятся позже.
window.addEventListener('load', function () {
    try {
        initCRTControls();
    } catch (e) {
        console.warn('[app] initCRTControls retry failed:', e);
    }
});

/**
 * Инициализация элементов управления масштабированием
 */
function initDisplayControls() {
    if (!window.displayModeManager) return;

    var sel = document.getElementById("display_scale_mode");
    if (sel) {
        sel.value = window.displayModeManager.policy;
    }

    var chk = document.getElementById("gpu_sharp_bilinear");
    var chkText = document.getElementById("gpu_sharp_bilinear_text");
    if (chk) {
        chk.checked = window.displayModeManager.gpuSharpBilinearEnabled;
        if (!window.displayModeManager.webglSupported) {
            chk.disabled = true;
            if (chkText) {
                chkText.title = "GPU Sharp-Bilinear недоступен (WebGL не поддерживается)";
            }
        }
    }

    initCRTControls();

    if (typeof updateTopControlsUI === 'function') {
        updateTopControlsUI();
    }
}

/**
 * Обновление внешнего вида верхних кнопок управления экраном, масштабом и джойстиком
 */
function updateTopControlsUI() {
    var isEn = (typeof localStorage !== 'undefined' && localStorage.getItem('siteLocale') === 'en');

    // 1. Кнопка режима экрана (usercolor)
    var btnColor = document.getElementById("btn-top-color");
    var selColor = document.getElementById("usercolor");
    if (btnColor && selColor) {
        var colVal = selColor.value || "COL";
        btnColor.classList.remove("mode-col", "mode-wb", "mode-gr4");
        var iconEl = btnColor.querySelector(".btn-icon");

        if (colVal === "COL") {
            btnColor.classList.add("mode-col");
            if (iconEl) iconEl.textContent = "🎨";
            btnColor.title = isEn ? "Display: Color Monitor (CTV) [click to toggle]" : "Экран: Цветной монитор (ЦТВ) [клик для смены]";
        } else if (colVal === "WB") {
            btnColor.classList.add("mode-wb");
            if (iconEl) iconEl.textContent = "⬛";
            btnColor.title = isEn ? "Display: Black & White Monitor [click to toggle]" : "Экран: Черно-Белый монитор [клик для смены]";
        } else if (colVal === "GR4") {
            btnColor.classList.add("mode-gr4");
            if (iconEl) iconEl.textContent = "🔘";
            btnColor.title = isEn ? "Display: Grayscale (GrayScale) [click to toggle]" : "Экран: Оттенки серого (GrayScale) [клик для смены]";
        }
    }

    // 1.5. Кнопка источника экрана (БК vs AZBK) - активна для конфигурации AZBK
    var btnScreen = document.getElementById("btn-top-screen");
    if (btnScreen) {
        if (base && base.isAZBK) {
            btnScreen.style.display = "inline-flex";
            var srcVal = (base.videoSource || "auto");
            btnScreen.classList.remove("mode-screen-auto", "mode-screen-bk", "mode-screen-azbk");
            var iconEl = btnScreen.querySelector(".btn-icon");

            if (srcVal === "bk") {
                btnScreen.classList.add("mode-screen-bk");
                if (iconEl) iconEl.textContent = "📺";
                btnScreen.title = isEn ? "Display: BK Screen (512×256) [click to toggle]" : "Экран: Экран БК (512×256) [клик для смены]";
            } else if (srcVal === "azbk") {
                btnScreen.classList.add("mode-screen-azbk");
                if (iconEl) iconEl.textContent = "🖥️";
                btnScreen.title = isEn ? "Display: AZBK VGA Screen (1024×768) [click to toggle]" : "Экран: Экран AZBK VGA (1024×768) [клик для смены]";
            } else {
                btnScreen.classList.add("mode-screen-auto");
                if (iconEl) iconEl.textContent = "🔀";
                btnScreen.title = isEn ? "Display: Auto (AZBK / BK) [click to toggle]" : "Экран: Авто (AZBK / БК) [клик для смены]";
            }
        } else {
            btnScreen.style.display = "none";
        }
    }

    // 2. Кнопка масштабирования (display_scale_mode)
    var btnScale = document.getElementById("btn-top-scale");
    var selScale = document.getElementById("display_scale_mode");
    if (btnScale && selScale) {
        var scaleVal = (window.displayModeManager && window.displayModeManager.policy) || selScale.value || "pixel_perfect";
        btnScale.classList.remove("mode-pixel", "mode-fit", "mode-auto");
        var iconEl = btnScale.querySelector(".btn-icon");

        if (scaleVal === "pixel_perfect") {
            btnScale.classList.add("mode-pixel");
            if (iconEl) iconEl.textContent = "🎯";
            btnScale.title = isEn ? "Scale: Pixel Perfect [click to toggle]" : "Масштаб: Pixel Perfect [клик для смены]";
        } else if (scaleVal === "fit_4_3") {
            btnScale.classList.add("mode-fit");
            if (iconEl) iconEl.textContent = "📐";
            btnScale.title = isEn ? "Scale: Fill Screen 4:3 [click to toggle]" : "Масштаб: Заполнить экран 4:3 [клик для смены]";
        } else {
            btnScale.classList.add("mode-auto");
            if (iconEl) iconEl.textContent = "⚡";
            btnScale.title = isEn ? "Scale: Auto (Pixel Perfect) [click to toggle]" : "Масштаб: Авто (Pixel Perfect) [клик для смены]";
        }
    }

    // 3. Кнопка режима джойстика / геймпада (gamepad_mode)
    var btnGamepad = document.getElementById("btn-top-gamepad");
    var selGamepad = document.getElementById("gamepad_mode");
    if (btnGamepad && selGamepad) {
        var gpVal = parseInt(selGamepad.value, 10);
        btnGamepad.classList.remove("mode-port-kb", "mode-port", "mode-kb", "mode-off");
        var iconEl = btnGamepad.querySelector(".btn-icon");

        if (gpVal === 3) {
            btnGamepad.classList.add("mode-port-kb");
            if (iconEl) iconEl.textContent = "🎮";
            btnGamepad.title = isEn ? "Joystick: Port 177714 + Keyboard (recommended) [click to toggle]" : "Джойстик: Порт 177714 + Клавиатура (рекомендуется) [клик для смены]";
        } else if (gpVal === 1) {
            btnGamepad.classList.add("mode-port");
            if (iconEl) iconEl.textContent = "🕹️";
            btnGamepad.title = isEn ? "Joystick: Port 177714 only [click to toggle]" : "Джойстик: Только порт 177714 [клик для смены]";
        } else if (gpVal === 2) {
            btnGamepad.classList.add("mode-kb");
            if (iconEl) iconEl.textContent = "⌨️";
            btnGamepad.title = isEn ? "Joystick: Keyboard only (arrows + space) [click to toggle]" : "Джойстик: Только клавиатура (стрелки + пробел) [клик для смены]";
        } else {
            btnGamepad.classList.add("mode-off");
            if (iconEl) iconEl.textContent = "🚫";
            btnGamepad.title = isEn ? "Joystick: Disabled [click to toggle]" : "Джойстик: Выключен [клик для смены]";
        }
    }
}
window.updateTopControlsUI = updateTopControlsUI;

/**
 * Циклическое переключение цветового режима экрана
 */
function cycleUserColor() {
    var selColor = document.getElementById("usercolor");
    if (!selColor) return;
    var current = selColor.value || "COL";
    var next = "COL";
    if (current === "COL") {
        next = "WB";
    } else if (current === "WB") {
        next = "GR4";
    } else {
        next = "COL";
    }
    userColor(next);
}
window.cycleUserColor = cycleUserColor;

/**
 * Циклическое переключение источника видео экрана (Авто -> БК -> AZBK)
 */
function cycleVideoSource() {
    if (!base || !base.isAZBK) return;
    var current = base.videoSource || "auto";
    var next = "auto";
    if (current === "auto") {
        next = "bk";
    } else if (current === "bk") {
        next = "azbk";
    } else {
        next = "auto";
    }
    base.setVideoSource(next);
    updateTopControlsUI();
    base.updCanvas();
}
window.cycleVideoSource = cycleVideoSource;

/**
 * Циклическое переключение режима масштабирования
 */
function cycleDisplayScaleMode() {
    var selScale = document.getElementById("display_scale_mode");
    if (!selScale) return;
    var current = (window.displayModeManager && window.displayModeManager.policy) || selScale.value || "pixel_perfect";
    var next = "pixel_perfect";
    if (current === "pixel_perfect") {
        next = "fit_4_3";
    } else if (current === "fit_4_3") {
        next = "auto";
    } else {
        next = "pixel_perfect";
    }
    selScale.value = next;
    updateDisplayScaleModeFromUI();
}
window.cycleDisplayScaleMode = cycleDisplayScaleMode;

/**
 * Циклическое переключение режима джойстика / геймпада
 */
function cycleGamepadMode() {
    var selGamepad = document.getElementById("gamepad_mode");
    if (!selGamepad) return;
    var current = parseInt(selGamepad.value, 10);
    var next = 3;
    if (current === 3) {
        next = 1;
    } else if (current === 1) {
        next = 2;
    } else if (current === 2) {
        next = 0;
    } else {
        next = 3;
    }
    selGamepad.value = next;
    updateGamepadModeFromUI();
}
window.cycleGamepadMode = cycleGamepadMode;

/**
 * Initialize emulator UI after page loads
 * Called when page loads, retries if elements not ready
 */
function loaded() {
    // Check if all required UI elements are loaded
    if (!areUIElementsReady()) {
        setTimeout(loaded, INIT_RETRY_DELAY);
        return;
    }
    
    // Initialize debug window
    dbg.init(UI_ELEMENTS.DEBUG_DIV);

    // Initialize display renderer
    if (window.displayRenderer) {
        window.displayRenderer.init(UI_ELEMENTS.CANVAS);
    }
    initDisplayControls();
    
    // Start main emulation loop
    FPSinit();
    
    // Initialize UI components
    touchLoads();
    updateKeyboardVisibility();
    try {
        var savedColor = localStorage.getItem('bk_usercolor') || 'COL';
        var colSel = GE("usercolor");
        if (colSel) colSel.value = savedColor;
    } catch (e) {}
    userColor();
    initVolumeSlider();
    initDefaultSound();
    
    // Setup event listeners
    setupKeyboardListener();
    setupFullscreenListeners();
    updateDisplayLayout();
    window.addEventListener('resize', updateDisplayLayout);

    // Initialize userboot from saved preference or URL parameters
    initUserBoot();

    // Handle URL parameters (auto-load games, etc.)
    handleURLParameters();

    updateTopControlsUI();
    if (typeof updateAzbkDrivesUI === 'function') {
        updateAzbkDrivesUI();
    }
}

/**
 * Initialize userboot from saved preference or URL parameters
 */
function initUserBoot() {
    var userbootEl = GE(UI_ELEMENTS.USERBOOT);
    if (!userbootEl) {
        return;
    }

    var targetBoot = null;
    try {
        if (typeof URLSearchParams !== 'undefined') {
            var params = new URLSearchParams(window.location.search);
            targetBoot = params.get('boot') || params.get('userboot');
            var platformParam = params.get('PLATFORM') || params.get('platform') || params.get('Platform');
            if (!targetBoot && platformParam) {
                if (/AZБК|AZBK/i.test(platformParam) || platformParam.indexOf('AZ') >= 0) {
                    targetBoot = (platformParam.indexOf('10') >= 0 || platformParam.indexOf('0010') >= 0) ? 'AZ10' : 'AZ11';
                } else if (/SMK|СМК/i.test(platformParam)) {
                    targetBoot = (platformParam.indexOf('10') >= 0 || platformParam.indexOf('0010') >= 0) ? 'SMK10' : 'SMK11';
                } else if (/FOCAL|ФОКАЛ/i.test(platformParam)) {
                    targetBoot = 'F10';
                } else if (/БЕЙСИК\s*2026|BASIC\s*2026/i.test(platformParam)) {
                    targetBoot = 'B26';
                } else if (platformParam.indexOf('11') >= 0) {
                    targetBoot = 'B11';
                } else {
                    targetBoot = 'B10';
                }
            }
        }
    } catch (e) {}

    // Auto-loaded games/files from URL take priority over saved boot, unless explicit boot/platform was provided
    var hasGameUrlParam = (href.indexOf(URL_PARAMS.GAME) > 0 || href.indexOf(URL_PARAMS.URL) > 0);
    if (hasGameUrlParam && !targetBoot) {
        return;
    }

    if (!targetBoot) {
        try {
            targetBoot = localStorage.getItem('bk_userboot');
        } catch (e) {}
    }

    if (targetBoot) {
        var isValid = false;
        for (var i = 0; i < userbootEl.options.length; i++) {
            if (userbootEl.options[i].value === targetBoot) {
                isValid = true;
                break;
            }
        }
        if (isValid) {
            userbootEl.value = targetBoot;
            if (targetBoot !== "B10") {
                userBoot();
            }
        }
    }
}

/**
 * User boot selection handler
 * Processes selections from the boot menu dropdown
 */
function userBoot() {
    var userbootEl = GE("userboot");
    if (!userbootEl) {
        return;
    }
    var selectedValue = userbootEl.value;
    
    // Clear any pending auto-keys and autostart acceleration
    BK_autokeys = [];
    finishAutostart();
    
    // Check if this is an action command or a persistent boot mode
    var isActionCommand = (
        selectedValue === "FScr" ||
        selectedValue === "RST" ||
        selectedValue === "RLD" ||
        selectedValue === "DBG" ||
        selectedValue === "Cheat" ||
        selectedValue === "aDSK0"
    );

    if (!isActionCommand) {
        try {
            localStorage.setItem('bk_userboot', selectedValue);
        } catch (e) {}
    } else if (selectedValue !== "RLD") {
        try {
            var saved = localStorage.getItem('bk_userboot');
            if (saved) {
                userbootEl.value = saved;
            }
        } catch (e) {}
    }
    
    switch (selectedValue) {
        // System modes
        case "B10":
        case "F10":
        case "B26":
        case "BASIC26":
        case "B11":
        case "base10":
        case "SMK10":
        case "SMK11":
            base.configurePlatform(selectedValue);
            var soundCardEl = GE("soundcard");
            if (soundCardEl && soundCardEl.value === "azbk") {
                soundCardEl.value = determineSoundCard(base.getSoundGuess());
                updateSoundCardSelector(true);
            }
            cpu.reset();
            if (typeof updateAzbkDrivesUI === 'function') {
                updateAzbkDrivesUI();
            }
            break;
            
        case "AZ10":
        case "AZ11":
            base.configurePlatform(selectedValue);
            var soundCardEl = GE("soundcard");
            if (soundCardEl && soundOn) {
                soundCardEl.value = "azbk";
                updateSoundCardSelector(true);
            }
            cpu.reset();
            if (typeof updateAzbkDrivesUI === 'function') {
                updateAzbkDrivesUI();
            }
            break;
            
        // Disk drive modes
        case "FDD10":
            startdisks(0, [], 1);  // BK-0010 with FDD
            break;
            
        case "FDD11":
            startdisks(1, [], 1);  // BK-0011M with FDD
            break;
            
        // System controls
        case "FScr":
            openFullscreen();
            break;
            
        case "RST":
            cpu.reset();
            break;
            
        case "RLD":
            // Reload page without parameters
            document.location.href = href.split('?')[0];
            break;
            
        // Games and software from disks - BK-0010
        case "Alx0A330":
            startdisks(0, ["ALEXSOFT.zip"], 1);
            break;
            
        case "NORDBK":
            startdisks(0, ["NORDBK10.zip"], 1);
            break;
            
        case "POP":
            startdisks(0, ["PRINCE.zip"], 1);
            break;
            
        // Games and software from disks - BK-0011M
        case "Alx1A330":
            startdisks(1, ["ALEXSOFT.zip"], 1);
            break;
            
        case "CSIMir":
            startdisks(1, ["CSIMIR.zip"], 1);
            sColor(9);  // Switch to color mode after 9 seconds
            break;
            
        case "MPage":
            startdisks(1, ["MPAGE1.zip", "MPAGE2.zip"], 1);
            sColor(9);
            break;
            
        case "AODOS":
            startdisks(1, ["AODOS.zip"], 1);
            break;
            
        case "MKDOS":
            startdisks(1, ["MKDOS.zip"], 1);
            break;
            
        case "Robcop":
            startdisks(1, ["ROBOCOP.zip"], 1);
            break;
            
        case "Revolt":
            startdisks(1, ["MK317.zip", "REVOLT.zip"], 1);
            break;
            
        case "MiCo":
            startdisks(1, ["MK317.zip", "MIAMI.zip"], 1);
            break;
            
        case "Mega":
            startdisks(1, ["TDR.zip"], 1);
            sColor(3);  // Switch to color mode after 3 seconds
            break;
            
        case "MzRz":
            startdisks(1, ["MZRLSE.zip"], 1);
            sColor(3);
            break;
            
        case "Insl":
            startdisks(1, ["INSULT.zip"], 1);
            sColor(3);
            break;
            
        case "BKMna":
            startdisks(1, ["BKMANIA97.zip", "BKMANIA96.zip"], 1);
            break;
            
        case "RayDreams":
            startdisks(1, ["raydreams.zip"], 1);
            break;
            
        case "AOMD2":
            startdisks(1, ["ALEXSOFT.zip", "AOMEDIA2.zip"], 1);
            break;
            
        case "AOMD3":
            startdisks(1, ["ALEXSOFT.zip", "AOMEDIA3.zip"], 1);
            break;
            
        // Special cases
        case "Covox":
            userGames("covox.zip");
            soundOn = 1;
            GE("soundcard").value = "cvx";
            break;
            
        case "aDSK0":
            // Add empty disk
            if (base.dsks) {
                fdc.addDisk("empty.bkd", []);
            }
            break;
            
        case "DBG":
            dbg.show();
            break;
            
        case "Cheat":
            cheatings.cheathelp();
            break;
    }
}

/**
 * Start BK with disk drives
 * @param {boolean} isBK11M - True for BK-0011M, false for BK-0010
 * @param {Array<string>} diskFiles - Array of disk image filenames to load
 * @param {boolean} shouldReset - True to reset CPU after setup
 */
function startdisks(isBK11M, diskFiles, shouldReset) {
    // Set appropriate model with FDD support
    if (isBK11M) {
        base.setFDD11Model();
    } else {
        base.setFDD10Model();
    }
    
    // Load disk images if provided
    if (diskFiles.length > 0) {
        // Shutdown existing drives if any
        if (base.dsks) {
            fdc.shutdown();
        }
        
        // Queue disks for loading
        LOADDSK = diskFiles;
        GoDisks();
    }
    
    // Clear fake tape state
    var tape = base.FakeTape;
    tape.prep = false;
    tape.filename = "";
    tape.bytes = [];
    tape.tapeIndex = 0;
    tape.archiveFiles = {};
    tape.archiveList = [];
    
    // Reset CPU if requested
    if (shouldReset) {
        cpu.reset();
    }
}

/**
 * Switch to color video mode after delay
 * @param {number} delaySec - Delay in seconds before switching
 */
function sColor(delaySec) {
    var COLOR_MODE = 2;
    setTimeout(function() { 
        base.setVideoMode(COLOR_MODE); 
    }, delaySec * 1000);
}

/**
 * Handle user color mode selection
 */
function userColor(newMode) {
    var colorSelect = GE("usercolor");
    if (newMode && colorSelect) {
        colorSelect.value = newMode;
    }
    
    var selectedMode = colorSelect ? colorSelect.value : "COL";
    
    var VIDEO_MODES = {
        "WB": 0,   // White/Black (monochrome)
        "GR4": 1,  // 4-color grayscale
        "COL": 2   // Color
    };
    
    var mode = VIDEO_MODES[selectedMode];
    if (mode !== undefined && base && typeof base.setVideoMode === 'function') {
        base.setVideoMode(mode);
    }

    try {
        localStorage.setItem('bk_usercolor', selectedMode);
    } catch (e) {}

    if (typeof updateTopControlsUI === 'function') {
        updateTopControlsUI();
    }
}

/**
 * Handle user speed selection
 */
function userSpeed() {
    var speed = BK_speed;
    var MHz = 1000000;
    var selectedSpeed = GE("userspeed").value;
    
    // Speed presets mapping
    var speedPresets = {
        // Real MHz modes
        "4MHz": function() { speed.MHz(4 * MHz, 0); },
        "an4MHz": function() { speed.MHz(4 * MHz, 1); },
        "3MHz": function() { speed.MHz(3 * MHz, 0); },
        "an3MHz": function() { speed.MHz(3 * MHz, 1); },
        
        // Custom presets with cycles and FPS
        "C4M": function() { speed.set(80000, 50); },
        "C3M": function() { speed.set(60000, 50); },
        "CS1": function() { speed.set(240000, 10); },
        "CS2": function() { speed.set(120000, 10); },
        "CS3": function() { speed.set(64000, 60); },
        "CS4": function() { speed.set(24000, 30); },
        "CS5": function() { speed.set(24000, 10); },
        "CF1": function() { speed.set(300000, 20); },
        "CF2": function() { speed.set(460000, 30); },
        "CF3": function() { speed.set(200000, 80); },
        "CF4": function() { speed.set(200000, 160); },
        "C50K4": function() { speed.set(50000, 250); },
        "C100K4": function() { speed.set(100000, 250); },
        "C200K4": function() { speed.set(200000, 250); },
        "C500K4": function() { speed.set(500000, 250); }
    };
    
    var preset = speedPresets[selectedSpeed];
    if (preset) {
        preset();
    }
    
    // Clear sound buffer after speed change
    base.soundClear();
}

/**
 * Load game from tape (BIN/COD file)
 * @param {string} filename - Optional filename, otherwise gets from dropdown
 */
function userGames(filename) {
    base.setBASIC10Model();
    cpu.reset();
    sColor(0);  // Switch to color immediately
    
    var file = filename || GE("usergames").value;
    if (file.length > 0) {
        Gbin.getUrl("files/" + file);
    }
}

/**
 * Start loading next disk from queue
 */
function GoDisks() {
    if (LOADDSK.length > 0) {
        Gbin.getUrl("files/" + LOADDSK[0]);
    }
}

/**
 * Handle user game selection from second dropdown (BK-0011M games)
 */
function userGM2() {
    var selectedFile = GE("usergm2").value;
    if (selectedFile !== "*") {
        startdisks(1, [selectedFile], 1);
    }
}

/**
 * Handle user BASIC program selection
 */
function userBasic() {
    var selectedFile = GE("userbasic").value;
    if (selectedFile !== "*") {
        Gbin.getUrl("files/" + selectedFile);
        sColor(0);  // Switch to color immediately
        cpu.reset();
    }
}

/**
 * Read memory dump as array of 16-bit words
 * @returns {Array<number>} Array of 16-bit words from entire memory (64K)
 */
function read16dump() {
    var dump = [];
    var MAX_ADDRESS = 0x10000;  // 64K address space
    var WORD_SIZE = 2;           // 16-bit = 2 bytes
    
    for (var addr = 0; addr < MAX_ADDRESS; addr += WORD_SIZE) {
        dump.push(base.readWORD(addr));
    }
    
    return dump;
}

// =====================================================
// UI Update Loop (runs every 3 seconds)
// =====================================================

// Fullscreen states
var FULLSCREEN_STATES = {
    OFF: 0,
    ACTIVATING: 1,
    ACTIVE: 2
};

// Z-index values for layering
var Z_INDEX = {
    CANVAS_FULLSCREEN: 8888,
    DEBUG_WINDOW: 9000
};

// Sound guess flags
var SOUND_FLAGS = {
    AY8910: 2,
    COVOX: 4,
    TURBOSOUND: 8
};

// Native canvas resolution (BK-0010 display)
var CANVAS_NATIVE_WIDTH = 512;
var CANVAS_NATIVE_HEIGHT = 256;

// Логический размер отображения в окне (CSS px): integer scale 2×3 от 512×256
var CANVAS_DISPLAY_WIDTH = 1024;
var CANVAS_DISPLAY_HEIGHT = 768;

/**
 * Apply fullscreen layout: определение доступного viewport и выбор оптимального
 * разрешения (Pixel Perfect или GPU Sharp-Bilinear) через единую систему DisplayMode.
 */
function applyFullscreenLayout() {
    var drop = GE(UI_ELEMENTS.DROP_FILE);
    if (drop) {
        drop.style.maxWidth = "";
    }

    // Добавляем класс is-fullscreen на <html> для корректной работы CSS-правил
    document.documentElement.classList.add('is-fullscreen');

    // Обновляем иконку кнопки
    updateFullscreenButtonIcon(true);

    FullScreen = FULLSCREEN_STATES.ACTIVE;
    updateDisplayLayout();
    if (base && typeof base.updCanvas === 'function') {
        base.updCanvas();
    }
}

/**
 * Restore normal (non-fullscreen) layout: сброс полноэкранного режима и пересчет дисплея.
 */
function restoreNormalLayout() {
    // Убираем класс is-fullscreen с <html>
    document.documentElement.classList.remove('is-fullscreen');

    // Обновляем иконку кнопки
    updateFullscreenButtonIcon(false);

    FullScreen = FULLSCREEN_STATES.OFF;
    updateDisplayLayout();
    if (base && typeof base.updCanvas === 'function') {
        base.updCanvas();
    }

    // Уведомляем родительское окно (BKStudio) о выходе из fullscreen
    // чтобы Monaco Editor мог пересчитать свои размеры
    try {
        if (window.parent && window.parent !== window) {
            window.parent.postMessage({ type: 'EMULATOR_FULLSCREEN_EXIT' }, '*');
        }
    } catch (e) {
        // Игнорируем ошибки cross-origin
    }
}

/**
 * Update fullscreen mode if needed (called from periodic UI loop; layout is driven by fullscreenchange).
 */
function updateFullscreenMode() {
    if (FullScreen === FULLSCREEN_STATES.ACTIVATING) {
        var el = getFullscreenElement();
        if (el) applyFullscreenLayout();
        else FullScreen = FULLSCREEN_STATES.OFF;
    }
}

/**
 * Keep debug window on top if active
 */
function updateDebugWindowZIndex() {
    if (dbg.active) {
        var debugDiv = GE(UI_ELEMENTS.DEBUG_DIV);
        if (debugDiv !== null) {
            debugDiv.style.zIndex = Z_INDEX.DEBUG_WINDOW;
        }
    }
}

/**
 * Update color mode selector to match current mode
 */
function updateColorModeSelector() {
    var colorSelect = GE("usercolor");
    if (colorSelect === null) return;
    
    var currentMode = base.getVideoMode();
    var modeNames = ["WB", "GR4", "COL"];
    var modeName = modeNames[currentMode] || "COL";
    
    if (modeName !== colorSelect.value) {
        colorSelect.value = modeName;
        try {
            localStorage.setItem('bk_usercolor', modeName);
        } catch (e) {}
        if (typeof updateTopControlsUI === 'function') {
            updateTopControlsUI();
        }
    }
}

/**
 * Update joystick checkbox state
 */
function updateJoystickCheckbox() {
    var joystickCheckbox = GE("overjoyst");
    if (joystickCheckbox !== null) {
        overJoystick = joystickCheckbox.checked ? 1 : 0;
    }
}

/**
 * Update Gamepad mode from UI selector
 */
function updateGamepadModeFromUI() {
    var modeSelect = GE("gamepad_mode");
    if (modeSelect && gamepadHandler) {
        var modeVal = parseInt(modeSelect.value, 10);
        gamepadHandler.setMode(modeVal, keymap);
        try {
            localStorage.setItem('bk_gamepad_mode', modeVal);
        } catch (e) {}
        if (typeof updateTopControlsUI === 'function') {
            updateTopControlsUI();
        }
    }
}

/**
 * Update Gamepad diagonal setting from UI checkbox
 */
function updateGamepadDiagonalsFromUI() {
    var diagCheckbox = GE("gamepad_diagonals");
    if (diagCheckbox && gamepadHandler) {
        gamepadHandler.useDiagonals = !!diagCheckbox.checked;
        try {
            localStorage.setItem('bk_gamepad_diagonals', diagCheckbox.checked ? '1' : '0');
        } catch (e) {}
    }
}

/**
 * Update Gamepad status banner/label in UI
 */
function updateGamepadStatusUI() {
    var statusEl = GE("gamepad_status");
    if (!statusEl || !gamepadHandler) return;

    var status = gamepadHandler.getStatus();
    var isEn = (typeof localStorage !== 'undefined' && localStorage.getItem('siteLocale') === 'en');

    if (status.connected) {
        var padName = status.name || 'Gamepad';
        if (padName.length > 28) padName = padName.substring(0, 26) + '…';
        statusEl.textContent = '🎮 ' + padName;
        statusEl.title = status.name;
        statusEl.className = 'gamepad-status gamepad-connected';
    } else {
        statusEl.textContent = isEn ? '🎮 No gamepad (press any button)' : '🎮 Геймпад не обнаружен (нажмите кнопку)';
        statusEl.title = isEn ? 'Connect gamepad and press any button to activate' : 'Подключите геймпад и нажмите любую кнопку для активации';
        statusEl.className = 'gamepad-status gamepad-disconnected';
    }
}

/**
 * Кэш последнего сконфигурированного состояния звуковой карты
 */
var _lastConfiguredSoundCard = null;
var _lastConfiguredSoundOn = null;

/**
 * Синхронизация состояния чекбокса включения звука
 */
function updateSoundCheckbox() {
    var soundCheckbox = GE("soundonoff");
    if (soundCheckbox === null) return;
    
    var shouldBeOn = (soundOn === 1);
    if (soundCheckbox.checked !== shouldBeOn) {
        soundCheckbox.checked = shouldBeOn;
    }
}

/**
 * Инициализация звука по умолчанию при старте страницы:
 * звук включен (soundOn = 1), выбрана звуковая карта "2xAY TurboSound" ("2x8910mx")
 */
function initDefaultSound() {
    soundOn = 1;
    var soundCheckbox = GE("soundonoff");
    if (soundCheckbox) {
        soundCheckbox.checked = true;
    }
    var soundCard = GE("soundcard");
    if (soundCard) {
        soundCard.value = (base && base.isAZBK) ? "azbk" : "2x8910mx";
    }
    updateSoundCardSelector(true);
}

/**
 * Определение типа звуковой карты по автоопределению
 * @param {number} soundGuess - Флаги звуковых устройств
 * @returns {string} Идентификатор звуковой карты
 */
function determineSoundCard(soundGuess) {
    if (base && base.isAZBK) {
        return "azbk";
    }
    if (soundGuess & SOUND_FLAGS.TURBOSOUND) {
        return "2x8910mx";
    }
    if (soundGuess & SOUND_FLAGS.COVOX) {
        return "cvx";
    }
    if (soundGuess & SOUND_FLAGS.AY8910) {
        return "2x8910mx";
    }
    return "2x8910mx";
}

/**
 * Обновление селектора звуковой карты и применение настроек
 * @param {boolean} force - Принудительно применить конфигурацию даже если значение не менялось
 */
function updateSoundCardSelector(force) {
    var soundCard = GE("soundcard");
    if (soundCard === null) return;
    
    // Если звук отключен — выставляем значение none без сброса буфера
    if (!soundOn) {
        if (soundCard.value !== "none") {
            soundCard.value = "none";
        }
    } else if (soundCard.value === "none") {
        // Автоопределение звуковой карты
        var soundGuess = base.getSoundGuess();
        soundCard.value = determineSoundCard(soundGuess);
    } else {
        // Автоопределение 2xAY TurboSound во время игры/демо
        var soundGuess = base.getSoundGuess();
        if ((soundGuess & SOUND_FLAGS.TURBOSOUND) && soundCard.value === "8910mx") {
            soundCard.value = "2x8910mx";
        }
    }
    
    soundCard.disabled = (soundOn === 0);
    
    var cardType = soundCard.value;
    
    // Переконфигурируем только если настройки действительно изменились или вызвано принудительно
    if (!force && cardType === _lastConfiguredSoundCard && soundOn === _lastConfiguredSoundOn) {
        return;
    }
    _lastConfiguredSoundCard = cardType;
    _lastConfiguredSoundOn = soundOn;
    
    var isAZBK = (cardType === "azbk");
    var isMenstr = (cardType === "menstr" || cardType === "menstr5");
    var isAY8910 = (cardType.substr(0, 4) === "8910" || cardType === "2x8910mx" || isAZBK);
    var isTurboSound = (cardType === "2x8910mx" || isAZBK);
    var hasPSG = cardType.indexOf("ps") > 0;
    var hasMixer = cardType.indexOf("mx") > 0 || isAZBK;
    var isCovox = (cardType === "cvx");
    
    base.sounds(isAY8910, hasMixer, hasPSG, isCovox, isTurboSound);
    
    // «Менестрель» (2x КР580ВИ53): включается независимо от AY/Covox;
    // "menstr5" — режим «5» (таймер ПРТ), "menstr" — режим «6»
    if (base.setMenstrEnabled) {
        base.setMenstrEnabled(isMenstr);
    }
    if (base.setMenstrMode5) {
        base.setMenstrMode5(cardType === "menstr5");
    }
    
    if (base.srend) {
        base.srend.azbkSoundEnabled = isAZBK;
    }
    
    // Автокоррекция на 3-канальный режим при обнаружении PSG
    if (hasPSG) {
        setTimeout(snd3cn, 1000);
    }
}

/**
 * Update PC (Program Counter) address display
 */
function updatePCDisplay() {
    var pcDisplay = GE(UI_ELEMENTS.PC_ADDR);
    if (pcDisplay === null) return;
    
    var PC_REGISTER = 7;
    var pc = cpu.regs[PC_REGISTER].toString(8);  // Octal format
    var paddedPC = ("000000").substr(pc.length) + pc;
    pcDisplay.innerHTML = "PC:" + paddedPC;
}

/**
 * Build HTML for files loaded display
 * @returns {string} HTML string
 */
function buildFilesLoadedHTML() {
    var html = "";
    
    // HTML templates
    var fileStyle = '<FONT COLOR="brown"><b><u>';
    var downloadLink = '<div title="To download" onclick="download(';
    var downloadLinkMid = ')" style="display:inline;cursor:pointer">';
    var downloadLinkEnd = '</div><a id="DOWNLOAD';
    var styleEnd = '"></a></u></b></FONT> ';
    
    // Show tape file if loaded
    var tapeFilename = base.FakeTape.filename;
    if (tapeFilename.length > 0) {
        html += tapeFilename + "  ";
    }
    
    // Show disk files if loaded
    if (base.dsks) {
        for (var driveIndex in fdc.drives) {
            var drive = fdc.drives[driveIndex];
            html += fileStyle + downloadLink + driveIndex + downloadLinkMid + 
                    "[" + drive.diskId + "]" + downloadLinkEnd + driveIndex + 
                    styleEnd + drive.imageName + "  ";
        }
    }
    
    return html;
}

/**
 * Update files loaded display
 */
function updateFilesLoadedDisplay() {
    var filesDisplay = GE("filesloaded");
    if (filesDisplay === null) return;
    
    var html = buildFilesLoadedHTML();
    if (html.length > 0) {
        filesDisplay.innerHTML = html;
    }
}

/**
 * Setup fullscreen checkbox layout.
 * В обычном режиме размер экрана фиксирован логически (1024×768 CSS px, только уменьшение при нехватке места).
 */
function setupFullscreenCheckbox() {
    var touchCheckbox = GE("TCFL");
    touchCheckbox.innerHTML = '<input type="checkbox" class="Ckbx" ' +
        'title="Включить полноэкранный режим" onclick="openFullscreen();">FullScreen<br>';
}

/**
 * Update touch buttons checkbox and layout
 */
function updateTouchButtonsCheckbox() {
    var touchCheckbox = GE("toucheson");
    if (touchCheckbox === null) return;
    
    touchCheckbox.checked = Touch_Buttons;
    
    var fullscreenContainer = GE("TCFL");
    
    // Setup fullscreen checkbox if touch buttons are off and not already setup
    if (!Touch_Buttons && fullscreenContainer.innerHTML.indexOf("FullScreen") < 0) {
        setupFullscreenCheckbox();
    }
    
    touchShow(Touch_Buttons);
}

/**
 * Main UI update loop - runs every 3 seconds
 * Updates various UI elements to reflect emulator state
 */
function userLoop3sec() {
    // Check if emulator is initialized
    if (!Emulator.isInitialized() || !dbg || !base || !cpu) {
        return;
    }
    
    // Update UI components
    updateFullscreenMode();
    updateDebugWindowZIndex();
    updateColorModeSelector();
    updateJoystickCheckbox();
    updateGamepadStatusUI();
    updateSoundCheckbox();
    updateSoundCardSelector();
    updatePCDisplay();
    updateFilesLoadedDisplay();
    updateTouchButtonsCheckbox();
}

// Start UI update loop (will be started after initialization)
var _uiUpdateInterval = null;

// =====================================================
// Sound Functions
// =====================================================

/**
 * Reset sound system (called when sound settings change)
 */
function snd() {
    base.soundClear();
}

/** Storage key for volume preference */
var VOLUME_STORAGE_KEY = 'bk-emulator-volume';

/** Default volume when none saved (first run): 0.15 */
var DEFAULT_VOLUME = 0.15;

/**
 * Slider position (0..1) -> volume (0..1).
 * First 80% of slider: 0..0.20 (step ~0.01), last 20%: 0.21..1.
 */
function positionToVolume(pos) {
    pos = Math.max(0, Math.min(1, pos));
    if (pos <= 0.8) return (pos / 0.8) * 0.20;
    return 0.21 + ((pos - 0.8) / 0.2) * (1 - 0.21);
}

/**
 * Volume (0..1) -> slider position (0..1).
 */
function volumeToPosition(vol) {
    vol = Math.max(0, Math.min(1, vol));
    if (vol <= 0.20) return (vol / 0.20) * 0.8;
    return 0.8 + ((vol - 0.21) / (1 - 0.21)) * 0.2;
}

/**
 * Set emulator volume from the volume slider (id="volume").
 * Saves actual volume to localStorage. Call from slider oninput/onchange.
 */
function setVolumeFromSlider() {
    var el = GE('volume');
    if (!el || typeof base === 'undefined') return;
    var pos = parseFloat(el.value, 10);
    if (isNaN(pos)) pos = volumeToPosition(DEFAULT_VOLUME);
    pos = Math.max(0, Math.min(1, pos));
    var vol = positionToVolume(pos);
    base.setVolume(vol);
    try { localStorage.setItem(VOLUME_STORAGE_KEY, String(vol)); } catch (e) {}
}

/**
 * Initialize volume slider: restore saved volume (or default 0.15) and attach handler.
 */
function initVolumeSlider() {
    var el = GE('volume');
    if (!el || typeof base === 'undefined') return;
    var vol = DEFAULT_VOLUME;
    var saved = null;
    try { saved = localStorage.getItem(VOLUME_STORAGE_KEY); } catch (e) {}
    if (saved !== null) {
        var v = parseFloat(saved, 10);
        if (!isNaN(v) && v >= 0 && v <= 1) vol = v;
    }
    el.value = volumeToPosition(vol);
    base.setVolume(vol);
    el.addEventListener('input', setVolumeFromSlider);
    el.addEventListener('change', setVolumeFromSlider);
}

/**
 * Force sound card selection to AY-8910 channel 3
 * Used for auto-correction when PSG mode is detected
 */
function snd3cn() {
    var soundCard = GE("soundcard");
    if (soundCard) {
        soundCard.value = "8910c3";
    }
}

// =====================================================
// Keyboard Functions (On-screen keyboard image)
// =====================================================

// =====================================================
// Virtual SVG Keyboard
// =====================================================

/**
 * Обновить видимость виртуальной клавиатуры и подписи кнопок
 */
function updateKeyboardVisibility() {
    var keyboardImage = GE("kbimage");
    var virtualKbd = GE("virtualkbd");
    var keyboardButton = GE("kbrd");
    var toggleBtn = GE("kb-toggle-btn");
    var visible = kbhnt.cur;

    if (keyboardImage) {
        if (visible && !keyboardImage.querySelector("img")) {
            keyboardImage.innerHTML = kbhnt.html;
        }
        if (virtualKbd) {
            virtualKbd.style.display = visible ? "" : "none";
        }
    }

    if (keyboardButton) {
        keyboardButton.value = (visible ? "Hide" : "Show") + " keyboard";
    }

    if (toggleBtn) {
        toggleBtn.classList.toggle("active", visible);
        toggleBtn.setAttribute("aria-pressed", visible ? "true" : "false");
    }

    if (visible) {
        syncVirtualKeyboardWidth();
    }
}

/**
 * Toggle on-screen keyboard visibility
 */
function kbShow() {
    kbhnt.cur = !kbhnt.cur;
    updateKeyboardVisibility();
}

/**
 * Get X coordinate from event (handles both mouse and touch events)
 * @param {Event} event - Mouse or touch event
 * @returns {number} X coordinate
 */
function getEventX(event) {
    return (typeof(event.clientX) === "undefined") ? event.pageX : event.clientX;
}

/**
 * Get Y coordinate from event (handles both mouse and touch events)
 * @param {Event} event - Mouse or touch event
 * @returns {number} Y coordinate
 */
function getEventY(event) {
    return (typeof(event.clientY) === "undefined") ? event.pageY : event.clientY;
}

/**
 * Extract coordinates from touch event
 * @param {TouchEvent} e - Touch event
 * @returns {{X: number, Y: number}} Coordinates
 */
function getTouchCoordinates(e) {
    var coords = { X: 0, Y: 0 };
    
    // Try to get touch from event.touches
    var touch = event.touches[0];
    if (typeof(touch) !== "undefined") {
        coords.X = getEventX(touch);
        coords.Y = getEventY(touch);
        return coords;
    }
    
    // Try originalEvent.touches (for jQuery events)
    if (e.originalEvent && e.originalEvent.touches[0]) {
        touch = e.originalEvent.touches[0];
        coords.X = getEventX(touch);
        coords.Y = getEventY(touch);
        return coords;
    }
    
    // Fallback to event itself
    coords.X = getEventX(e);
    coords.Y = getEventY(e);
    return coords;
}

/**
 * Extract coordinates from mouse event
 * @param {MouseEvent} e - Mouse event
 * @returns {{X: number, Y: number}} Coordinates
 */
function getMouseCoordinates(e) {
    return {
        X: getEventX(e),
        Y: getEventY(e)
    };
}

/**
 * Check if event is a touch event
 * @param {string} eventType - Event type
 * @returns {boolean} True if touch event
 */
function isTouchEvent(eventType) {
    return eventType === 'touchstart' || eventType === 'touchmove' ||
           eventType === 'touchend' || eventType === 'touchcancel';
}

/**
 * Check if event is a mouse event
 * @param {string} eventType - Event type
 * @returns {boolean} True if mouse event
 */
function isMouseEvent(eventType) {
    return eventType === 'mousedown' || eventType === 'mouseup' ||
           eventType === 'mousemove' || eventType === 'mouseover' ||
           eventType === 'mouseout' || eventType === 'mouseenter' ||
           eventType === 'mouseleave';
}

/**
 * Элемент изображения SVG-клавиатуры
 * @returns {HTMLImageElement|null}
 */
function getKeyboardSvgImage() {
    return GE("kbd-svg") || (GE("kbimage") && GE("kbimage").querySelector("img"));
}

/**
 * Вспышка нажатой клавиши
 * @param {{X0: number, Y0: number, X2: number, Y2: number}} keyBounds - границы в viewBox
 */
function showKeyPressFlash(keyBounds) {
    var overlay = GE("kboverlay");
    var img = getKeyboardSvgImage();
    if (!overlay || !img || !bkkeys || !bkkeys.vkbViewBox) {
        return;
    }

    var rect = img.getBoundingClientRect();
    var vb = bkkeys.vkbViewBox;
    if (!rect.width || !rect.height) {
        return;
    }

    var flash = document.createElement("div");
    flash.className = "kb-flash";
    flash.style.left = (keyBounds.X0 / vb.w * rect.width) + "px";
    flash.style.top = (keyBounds.Y0 / vb.h * rect.height) + "px";
    flash.style.width = ((keyBounds.X2 - keyBounds.X0) / vb.w * rect.width) + "px";
    flash.style.height = ((keyBounds.Y2 - keyBounds.Y0) / vb.h * rect.height) + "px";

    overlay.appendChild(flash);
    setTimeout(function() {
        if (flash.parentNode) {
            flash.parentNode.removeChild(flash);
        }
    }, KEY_FLASH_DURATION);
}

/**
 * Handle keyboard image press/click
 * Determines which key was pressed on the on-screen keyboard
 * @param {Event} e - Mouse or touch event
 */
function kbPressed(e) {
    var img = getKeyboardSvgImage();
    if (!img || !bkkeys || !bkkeys.vkbViewBox) {
        return;
    }

    if (e.cancelable) {
        e.preventDefault();
    }

    var clientCoords = { X: 0, Y: 0 };

    // Extract coordinates based on event type
    if (isTouchEvent(e.type)) {
        clientCoords = getTouchCoordinates(e);
    } else if (isMouseEvent(e.type)) {
        clientCoords = getMouseCoordinates(e);
    }

    var rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) {
        return;
    }

    var vb = bkkeys.vkbViewBox;
    // Координаты клика в пространстве SVG viewBox
    var coords = {
        X: (clientCoords.X - rect.left) * (vb.w / rect.width),
        Y: (clientCoords.Y - rect.top) * (vb.h / rect.height)
    };

    // Send key press to emulator and show flash feedback
    if (bkkeys.kbpressed(coords)) {
        showKeyPressFlash(coords);
    }
}

// =====================================================
// Download Function (Disk Image Download)
// =====================================================

var DOWNLOAD_PREFIX = "nw_";  // Prefix for downloaded disk images

/**
 * Download disk image from emulator
 * Creates a blob from disk data and triggers download
 * @param {number} driveIndex - Index of the drive to download
 */
function download(driveIndex) {
    var downloadLink = GE("DOWNLOAD" + driveIndex);
    var disk = fdc.drives[driveIndex];
    
    // Get disk data resized to standard format (819200 bytes)
    var diskData = disk.reSized819200();
    
    // Create blob for download
    var blob = new Blob([diskData], { type: "text/plain" });
    
    // Setup download link
    downloadLink.href = URL.createObjectURL(blob);
    downloadLink.download = DOWNLOAD_PREFIX + disk.imageName;
    
    // Trigger download
    downloadLink.click();
}

// =====================================================
// Fullscreen Functions (Cross-browser fullscreen API)
// =====================================================

/**
 * Обновляет иконку кнопки полноэкранного режима в зависимости от состояния.
 * @param {boolean} isFullscreen - true если включён fullscreen
 */
function updateFullscreenButtonIcon(isFullscreen) {
    var btn = document.querySelector('.fullscreen-btn');
    if (!btn) return;
    btn.textContent = isFullscreen ? '✕' : '⛶';
    btn.title = isFullscreen ? 'Выйти из полноэкранного режима' : 'Полноэкранный режим';
}

/**
 * Переключает полноэкранный режим: если активен — выходит, если нет — входит.
 * Используется как единая точка входа для кнопки fullscreen.
 */
function toggleFullscreen() {
    if (getFullscreenElement()) {
        closeFullscreen();
    } else {
        openFullscreen();
    }
}

/**
 * Enter fullscreen mode: в fullscreen переводится контейнер #dropfile,
 * внутри которого находится только экран БК. Масштаб вверх относительно окна допускается только здесь.
 */
function openFullscreen() {
    var dropfile = GE(UI_ELEMENTS.DROP_FILE);
    if (!dropfile) return;
    var el = dropfile;
    if (el.requestFullscreen) el.requestFullscreen();
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    else if (el.mozRequestFullScreen) el.mozRequestFullScreen();
    else if (el.msRequestFullscreen) el.msRequestFullscreen();
    else FullScreen = FULLSCREEN_STATES.OFF;
}

/**
 * Exit fullscreen mode
 * Uses cross-browser compatible fullscreen API
 */
function closeFullscreen() {
    var doc = document;
    if (doc.exitFullscreen) doc.exitFullscreen();
    else if (doc.webkitExitFullscreen) doc.webkitExitFullscreen();
    else if (doc.msExitFullscreen) doc.msExitFullscreen();
    // restoreNormalLayout() вызывается из обработчика fullscreenchange
}

/**
 * Get current fullscreen element (cross-browser).
 * @returns {Element|null}
 */
function getFullscreenElement() {
    var d = document;
    return d.fullscreenElement || d.webkitFullscreenElement || d.mozFullScreenElement || d.msFullscreenElement || null;
}

/**
 * Setup fullscreen change listener: apply or restore layout when entering/leaving fullscreen.
 */
function setupFullscreenListeners() {
    var events = ["fullscreenchange", "webkitfullscreenchange", "mozfullscreenchange", "MSFullscreenChange"];
    function onFullscreenChange() {
        var el = getFullscreenElement();
        if (el) {
            FullScreen = FULLSCREEN_STATES.ACTIVATING;
            // Откладываем на следующий кадр: браузер завершает fullscreen-переход
            // и window.innerWidth/innerHeight успевают обновиться до screen-размеров
            requestAnimationFrame(function() {
                applyFullscreenLayout();
            });
        } else {
            restoreNormalLayout();
        }
    }
    for (var i = 0; i < events.length; i++) {
        document.addEventListener(events[i], onFullscreenChange, false);
    }
}

/**
 * Дополняет число ведущим нулём до двух цифр.
 * @param {number} n
 * @returns {string}
 */
function pad2(n) {
    return (n < 10 ? "0" : "") + n;
}

/**
 * Метка даты и времени для имени скриншота: YYYY-MM-DD_HHMMSS
 * @param {Date} [date]
 * @returns {string}
 */
function formatScreenshotTimestamp(date) {
    var d = date || new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + "_" +
        pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
}

/** Расширения файла игры в URL, которые убираются из имени скриншота */
var SCREENSHOT_URL_STRIP_EXTS = [".zip", ".bin", ".img", ".dsk", ".bkd", ".hdi", ".hds"];

/**
 * Имя загруженного через ?URL=... файла без пути и без расширения (.zip, .bin, .img, .dsk).
 * @returns {string} Пустая строка, если параметра URL нет
 */
function getUrlLoadedFileBaseName() {
    var locationHref = document.location.href;
    var urlParamIndex = locationHref.indexOf(URL_PARAMS.URL);
    if (urlParamIndex < 0) {
        return "";
    }

    var fileUrl = locationHref.substr(urlParamIndex + URL_PARAMS.URL.length);
    var ampersandIndex = fileUrl.indexOf("&");
    if (ampersandIndex >= 0) {
        fileUrl = fileUrl.substr(0, ampersandIndex);
    }
    if (!fileUrl.length) {
        return "";
    }

    try {
        fileUrl = decodeURIComponent(fileUrl);
    } catch (e) {
        // оставляем как есть
    }

    var slash = Math.max(fileUrl.lastIndexOf("/"), fileUrl.lastIndexOf("\\"));
    var name = slash >= 0 ? fileUrl.substr(slash + 1) : fileUrl;

    var lower = name.toLowerCase();
    var i;
    for (i = 0; i < SCREENSHOT_URL_STRIP_EXTS.length; i++) {
        var ext = SCREENSHOT_URL_STRIP_EXTS[i];
        if (lower.length > ext.length && lower.substr(lower.length - ext.length) === ext) {
            name = name.substr(0, name.length - ext.length);
            lower = name.toLowerCase();
        }
    }

    name = name.replace(/[\\/:*?"<>|]/g, "").trim();
    return name;
}

/**
 * Имя файла скриншота: bk-emulator-screenshot_YYYY-MM-DD_HHMMSS.png
 * или {game}_bk-emulator-screenshot_... при ?URL=...
 * @returns {string}
 */
function buildScreenshotFilename() {
    var stamp = formatScreenshotTimestamp();
    var core = "bk-emulator-screenshot_" + stamp + ".png";
    var gameBase = getUrlLoadedFileBaseName();
    if (gameBase.length > 0) {
        return gameBase + "_" + core;
    }
    return core;
}

/**
 * Screenshot the current canvas content and trigger download as PNG
 */
function takeScreenshot() {
    var canvas = GE(UI_ELEMENTS.CANVAS);
    if (!canvas) return;

    var dataURL;
    var isAzbkScreen = (base && typeof base.isAzbkScreenActive === 'function' && base.isAzbkScreenActive());
    if (isAzbkScreen && base.azbkController && base.azbkController.video) {
        var azVideo = base.azbkController.video;
        azVideo.renderFrame(base.azbkController.ram);
        var azImg = azVideo.getImageData();
        var out = document.createElement("canvas");
        out.width = azImg.width || 1024;
        out.height = azImg.height || 768;
        var ctx = out.getContext("2d");
        if (ctx) {
            ctx.putImageData(azImg, 0, 0);
        }
        dataURL = out.toDataURL("image/png");
    } else {
        var fbCanvas = (base && typeof base.getFramebufferCanvas === 'function') ? base.getFramebufferCanvas() : null;
        if (fbCanvas) {
            // Создаем классический четкий снимок 1024×768 (целочисленный 2×3 scale от 512×256)
            var out = document.createElement("canvas");
            out.width = 1024;
            out.height = 768;
            var ctx = out.getContext("2d");
            if (ctx) {
                ctx.imageSmoothingEnabled = false;
                ctx.drawImage(fbCanvas, 0, 0, 512, 256, 0, 0, 1024, 768);
            }
            dataURL = out.toDataURL("image/png");
        } else {
            dataURL = canvas.toDataURL("image/png");
        }
    }

    // Create temporary link for download
    var link = document.createElement("a");
    link.href = dataURL;
    link.download = buildScreenshotFilename();

    // Trigger download
    link.click();
}

// =====================================================
// Save/Load State Functions
// =====================================================

/**
 * Build filename for saved state file
 * @param {boolean} [compressed=false] - True for GZIP-compressed file
 * @returns {string} Filename like bk-state_YYYY-MM-DD_HHMMSS.json.gz
 */
function buildStateSaveFilename(compressed) {
    var stamp = formatScreenshotTimestamp();
    return compressed ? ('bk-state_' + stamp + '.json.gz') : ('bk-state_' + stamp + '.json');
}

/**
 * Save emulator state to file (GZIP if supported by browser)
 * Captures CPU registers and full memory dump + system configuration
 */
async function saveEmulatorState() {
    if (!Emulator.isInitialized()) {
        alert('Emulator not initialized');
        return;
    }
    
    var stateData = Emulator.saveState();
    if (!stateData) {
        alert('Failed to save state');
        return;
    }
    
    try {
        // Компактный JSON — лучше сжимается
        var jsonString = JSON.stringify(stateData);
        var result = await StateCompression.compressStateJson(jsonString);
        var blob;
        var filename;
        
        if (result.compressed) {
            blob = new Blob([result.data], { type: 'application/gzip' });
            filename = buildStateSaveFilename(true);
        } else {
            blob = new Blob([result.data], { type: 'application/json' });
            filename = buildStateSaveFilename(false);
            console.warn('GZIP недоступен в браузере, сохранён несжатый JSON');
        }
        
        var url = URL.createObjectURL(blob);
        var link = document.createElement('a');
        link.href = url;
        link.download = filename;
        link.click();
        
        URL.revokeObjectURL(url);
        console.log('State file downloaded: ' + filename);
    } catch (err) {
        alert('Failed to save state: ' + err.message);
        console.error('Error saving state file: ' + err);
    }
}

/**
 * Load emulator state from file
 * Supports GZIP (.json.gz) and plain JSON (.json)
 */
function loadEmulatorState() {
    if (!Emulator.isInitialized()) {
        alert('Emulator not initialized');
        return;
    }
    
    var fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.json,.json.gz,.gz,application/json,application/gzip';
    
    fileInput.onchange = function(event) {
        var file = event.target.files[0];
        if (!file) return;
        
        var reader = new FileReader();
        reader.onload = async function(e) {
            try {
                var jsonString = await StateCompression.decompressStateFile(e.target.result);
                var stateData = JSON.parse(jsonString);
                
                var success = Emulator.loadState(stateData);
                if (success) {
                    alert('State loaded successfully');
                    console.log('State loaded from file: ' + file.name);
                } else {
                    alert('Failed to load state');
                }
            } catch (err) {
                alert('Invalid state file: ' + err.message);
                console.error('Error parsing state file: ' + err);
            }
        };
        
        reader.readAsArrayBuffer(file);
    };
    
    fileInput.click();
}

// =====================================================
// AZBK Virtual Drives & UI Management
// =====================================================

/**
 * Обработчик светодиодной индикации активности дисков AZBK
 */
function onAzbkDiskActivity(unit, isWrite) {
    var led = document.getElementById('azbk_disk_led');
    var nameEl = document.getElementById('azbk_disk_name');
    if (!led) return;
    led.style.display = 'inline-flex';
    if (nameEl) nameEl.textContent = 'D' + unit;
    led.classList.remove('active-read', 'active-write');
    led.classList.add(isWrite ? 'active-write' : 'active-read');
    if (window._azbkLedTimer) clearTimeout(window._azbkLedTimer);
    window._azbkLedTimer = setTimeout(function() {
        led.classList.remove('active-read', 'active-write');
    }, 150);
}

/**
 * Обновление элементов интерфейса виртуальных дисков AZBK
 */
function updateAzbkDrivesUI() {
    var group = document.getElementById('azbk_options_group');
    var led = document.getElementById('azbk_disk_led');
    var isAz = !!(base && base.isAZBK && base.azbkController);

    if (group) {
        group.style.display = isAz ? 'block' : 'none';
    }
    if (led) {
        led.style.display = isAz ? 'inline-flex' : 'none';
    }

    if (!isAz) return;

    if (!base.azbkController.onDiskActivity) {
        base.azbkController.onDiskActivity = onAzbkDiskActivity;
    }

    for (var i = 0; i < 4; i++) {
        var nameEl = document.getElementById('azbk_d' + i + '_name');
        if (nameEl) {
            var drv = base.azbkController.drives[i];
            nameEl.textContent = (drv && drv.name) ? drv.name : '(нет диска)';
            nameEl.title = (drv && drv.name) ? (drv.name + ' (' + Math.round(drv.sizeBytes / 1024) + ' KB)') : '';
        }
    }
}

/**
 * Монтирование файла образа в привод AZBK через <input type="file">
 */
function azbkMountFileInput(unit, inputEl) {
    if (!inputEl || !inputEl.files || !inputEl.files[0]) return;
    var file = inputEl.files[0];
    var reader = new FileReader();
    reader.onload = function(e) {
        if (base && base.azbkController) {
            var u8 = new Uint8Array(e.target.result);
            base.azbkController.attachDisk(unit, file.name, u8);
            updateAzbkDrivesUI();
            console.log('AZBK: смонтирован диск ' + file.name + ' в D' + unit);
        }
    };
    reader.readAsArrayBuffer(file);
    inputEl.value = ''; // Сброс для повторного выбора того же файла
}

/**
 * Размонтирование виртуального диска AZBK
 */
function azbkEjectDrive(unit) {
    if (base && base.azbkController) {
        base.azbkController.detachDisk(unit);
        updateAzbkDrivesUI();
        console.log('AZBK: извлечен диск D' + unit);
    }
}

// =====================================================
// Initialization
// =====================================================

// Store current page URL for later use (game loading, parameter parsing)
var href = document.location.href;

// =====================================================
// Early Initialization (executed immediately)
// =====================================================

// UI update interval (ms)
var UI_UPDATE_INTERVAL = 3000;

/**
 * Immediately Invoked Function Expression (IIFE)
 * Initializes emulator core components before page fully loads
 */
(function initializeEmulator() {
    // Initialize Emulator object and set up global references
    Emulator.init();
    
    // Start periodic UI update loop (updates every 3 seconds)
    _uiUpdateInterval = setInterval(userLoop3sec, UI_UPDATE_INTERVAL);
    
    console.log('BK Emulator core initialized successfully');
})();
