/**
 * BaseBK001x - Base class for BK-0010/BK-0011M emulator
 * 
 * Базовый класс эмулятора советских компьютеров БК-0010/БК-0011М
 * 
 * Responsibilities:
 * - Memory management (RAM, ROM, memory mapping)
 * - Video output (display rendering, video modes, palettes)
 * - Sound synthesis (speaker, AY-8910, Covox)
 * - Input handling (keyboard, joystick)
 * - I/O operations (ports, registers)
 * - Tape emulation (BIN file loader)
 * - Floppy disk controller interface
 * 
 * Memory layout:
 * - 0x00000-0x0FFFF: RAM (64KB)
 * - 0x10000-0x13FFF: Monitor ROM (16KB) @100000
 * - 0x14000-0x19FFF: BASIC ROM (24KB) @120000
 * - 0x1E000-0x1EFFF: Disk ROM (4KB) @160000
 * 
 * (c) 2025-2026 - by Ivan "VDM" Kalininskiy <https://t.me/VanDamM>
 */
BaseBK001x = function()
{
  var self = this;
  
  // =====================================================
  // Constants
  // =====================================================
  
  // Memory sizes
  var MEMORY_SIZE = 110592;        // Total memory array size (64KB RAM + ROMs)
  var RAM_SIZE = 65536;            // 64KB RAM
  var MEMORY_MAP_PAGES = 8;        // Number of memory mapping pages
  var PAGE_SIZE = 4096;            // 4KB per memory page
  
  // Memory addresses (octal notation used in original BK)
  var ADDR_MONITOR_ROM = 65536;    // 0x10000 = @100000 (octal)
  var ADDR_BASIC_ROM = 69632;      // 0x11000 = @120000 (octal)
  var ADDR_BK11M_OS = 81920;       // 0x14000 = BK-11M OS ROM
  var ADDR_BK11M_EXT = 86016;      // 0x15000 = BK-11M extension
  var ADDR_BK11M_BASIC1 = 90112;   // 0x16000 = BK-11M BASIC part 2
  var ADDR_BK11M_BASIC0 = 94208;   // 0x17000 = BK-11M BASIC part 1
  var ADDR_DISK_ROM = 102400;      // 0x19000 = @160000 (octal)
  var ADDR_TESTS_ROM = 106496;     // 0x1A000 = BK-0010 Tests ROM (MSTD) @160000 (octal)
  
  // ROM sizes
  var MONITOR_ROM_SIZE = 8192;     // 8KB
  var BASIC_ROM_SIZE = 24576;      // 24KB
  var DISK_ROM_SIZE = 4096;        // 4KB
  var TESTS_ROM_SIZE = 4096;       // 8KB (4032 words = 8064 bytes)
  var BASIC10_SKIP = -64;          // Skip bytes for BASIC 10
  
  // Video modes
  var VIDEO_MODE_BW = 0;           // Black & White
  var VIDEO_MODE_GRAY4 = 1;        // 4 grayscale colors
  var VIDEO_MODE_COLOR16 = 2;      // 16 colors
  
  // Tape speed
  var DEFAULT_TAPE_SPEED = 272;
  
  // =====================================================
  // Memory and Memory Mapping
  // =====================================================
  
  var memory = new Array(MEMORY_SIZE);           // Main memory array
  
  var mmap = new Array(MEMORY_MAP_PAGES);        // Memory mapping table
  var mmap_readable = new Array(MEMORY_MAP_PAGES);   // Read permissions
  var mmap_writeable = new Array(MEMORY_MAP_PAGES);  // Write permissions
  var rom160length = 0;                          // Length of ROM at 160000
  
  // =====================================================
  // Registers
  // =====================================================
  
  var syswritereg = 0;             // System write register
  var iowritereg = 0;              // I/O write register
  var ioreadreg = 0;               // I/O read register
  var write176650 = 0;             // IRPS write register (176650 octal)
  
  var scrollReg = 0o1330;          // Scroll register (initial value 01330 for BK-0010)
  var scrollPos = 0;               // Scroll position
  var paletteReg = 0;              // Регистр палитры (бит 14: 0 = прерывание 50 Гц разрешено)

  // Растровая синхронизация и мультиколор (BK-0011M)
  var videoFrameStartCycle = 0;    // Такт CPU начала текущего видеокадра (момент VBLANK)
  var lastRenderedLine = -1;       // Последняя отрисованная строка экрана (-1 = ещё не рисовались)
  var CYCLES_PER_LINE = 256;       // 64 мкс при 4 МГц = 256 тактов на строку
  var VBLANK_LINES = 56;           // 56 строк кадрового гашения
  var VBLANK_CYCLES = 14336;       // 56 * 256 = 14336 тактов
  
  // =====================================================
  // Video State
  // =====================================================
  
  var videoMode = VIDEO_MODE_BW;   // Current video mode
  var is11M = false;               // True if BK-0011M model

  // =====================================================
  // Hardware Components
  // =====================================================
  
  var timer = new CPUTimer();      // CPU timer
  var keyboard = new Keyboard();   // Keyboard controller
  var sregs = new SystemRegs();    // System registers
  var joystick = new Joystick();   // Joystick controller
  var plugins = [];                // Plugin devices array
  
  // =====================================================
  // Sound Components
  // =====================================================
  
  var srend = new SoundRenderer(); // Sound renderer
  var synth = new TurboSound();    // TurboSound / AY-8910 sound chip emulator
  var menstr = new Menestrel();    // «Менестрель»: 2x КР580ВИ53 на порту 0o177714
  var menstrEnabled = false;       // девайс включается выбором звуковой карты UI
  
  // Sound detection flags
  var SOUND_NONE = 0;
  var SOUND_SPEAKER = 1;
  var SOUND_AY8910_OR_COVOX = 2;
  var SOUND_TURBOSOUND = 8;

  // Счетчик тактов для кадрового прерывания 50 Гц (IRQ2 на БК-11М)
  self.nextIrqCycle = 80000;
  var synth_guess = SOUND_NONE;    // Detected sound hardware
  var tapeDelay = 0;               // Tape loading delay
  var lastTape = 0;                // Last tape operation time
  var TAPE_SPEED = DEFAULT_TAPE_SPEED;  // Tape read speed
  
  // Covox (DAC) settings
  var covoxEnabled = false;        // Covox DAC enabled
  var covoxSmart = false;          // Smart Covox mode
  var covoxByte = false;           // Byte-wide Covox mode
  var ayRegLatched = false;        // Latch flag for AY register selection to isolate from Covox
  var lastAYLatchCycle = 0;        // CPU cycle of last AY register latch to isolate Covox from AY routines
  
  // =====================================================
  // Color Palettes
  // =====================================================
  
  // Monochrome/grayscale palette (4 colors)
  var monoColorRGB = [
    [0, 0, 0],       // Black
    [60, 60, 60],    // Dark gray
    [250, 250, 250], // White
    [130, 130, 130]  // Light gray
  ];
  
  // Define base colors (RGB triplets)
  var Black = [0, 0, 0];
  var Blue = [0, 0, 255];
  var Green = [0, 255, 0];
  var Red = [255, 0, 0];
  var Yellow = [255, 255, 0];
  var Magenta = [255, 0, 255];
  var Cyan = [0, 255, 255];
  var White = [255, 255, 255];
  var DarkRed = [139, 0, 0];
  var RedBrown = [128, 64, 0];
  var Salad = [85, 171, 85];
  var LightGreen = [128, 255, 128];
  var Violet = [238, 130, 238];
  var VioletBlue = [138, 43, 226];
  
  // Full color palette (16 palettes × 4 colors each)
  var fullColorRGB = [
    // Palette 0: Basic colors
    Black, Blue, Green, Red,
    // Palette 1: Bright colors
    Black, Yellow, Magenta, Red,
    // Palette 2: Cyan tones
    Black, Cyan, Blue, Magenta,
    // Palette 3: Green-Yellow tones
    Black, Green, Cyan, Yellow,
    // Palette 4: Magenta-White tones
    Black, Magenta, Cyan, White,
    // Palette 5: White tones
    Black, White, White, White,
    // Palette 6: Red-Brown tones
    Black, DarkRed, RedBrown, Red,
    // Palette 7: Green-Yellow tones
    Black, Salad, LightGreen, Yellow,
    // Palette 8: Violet tones
    Black, Violet, VioletBlue, Magenta,
    // Palette 9: Mixed tones
    Black, LightGreen, VioletBlue, RedBrown,
    // Palette 10: Violet-Red tones
    Black, Salad, Violet, DarkRed,
    // Palette 11: Cyan-Red tones
    Black, Cyan, Yellow, Red,
    // Palette 12: RGB
    Black, Red, Green, Cyan,
    // Palette 13: Cyan-White tones
    Black, Cyan, Yellow, White,
    // Palette 14: Yellow-Green-White tones
    Black, Yellow, Green, White,
    // Palette 15: Cyan-Green-White tones
    Black, Cyan, Green, White
  ];
  
  var modePaletteMaps = [];        // Precalculated palette maps for rendering
  var readDTO = QBusReadDTO(-1);   // Q-Bus read data transfer object
  
  var HDret = { data: 0 };         // Hardware device return data
  
  // =====================================================
  // Canvas and Rendering Variables
  // =====================================================
  
  var CS;          // Canvas context
  var CX;          // Canvas X size
  var gDATA;       // Graphics data array
  var Px = [];     // Pixel buffer
  var Bf = [];     // Buffer
  
  var Cmap;        // Current color map
  var Base;        // Video memory base address
  var Limit;       // Video memory limit
  
  // =====================================================
  // Public Properties
  // =====================================================
  
  /**
   * Fake tape emulation state
   * Used for loading BIN files as if from magnetic tape
   */
  this.FakeTape = {
    prep: false,      // True when tape is ready to load
    filename: "",     // Loaded tape filename
    bytes: [],        // Tape data bytes
    startAddr: 0,     // Адрес запуска загруженной программы
    tapeIndex: 0,     // Индекс следующего оверлея в archiveList
    archiveFiles: {}, // Все распакованные файлы архива
    archiveList: []   // Список файлов в порядке следования в архиве
  };

  /**
   * Проверка наличия оверлеев для виртуальной ленты
   * @returns {boolean}
   */
  this.hasTapeOverlays = function() {
    return !!(self.FakeTape && self.FakeTape.archiveList && self.FakeTape.archiveList.length > 1);
  };
  
  /**
   * Disk drives enabled flag
   * True when FDD (floppy disk drive) is enabled
   */
  this.dsks = false;
  
  /**
   * SMK-512 controller enabled flag
   */
  this.isSMK512 = false;
  this.smkMemory = null;
  this.smkIde = null;

  /**
   * AZBK controller enabled flag
   */
  this.isAZBK = false;
  this.azbkController = null;

  /**
   * Ссылка на центральный процессор (K1801VM1)
   */
  this.cpu = null;
  this.setCpu = function(c) {
    self.cpu = c;
  };

  /**
   * Memory remap flag
   * Used for alternative memory mapping schemes
   */
  this.remap = false;
  
  // =====================================================
  // Public Methods - System Info
  // =====================================================
  
  /**
   * Check if current model is BK-0011M
   * @returns {boolean} True if BK-0011M, false if BK-0010
   */
  this.isM = function() {
    return is11M;
  };
  
  // =====================================================
  // Public Methods - Cycle Management
  // =====================================================
  
  /**
   * Minimize cycle counters to prevent overflow
   * Subtracts a fixed amount from all cycle counters while maintaining relative timing
   */
  this.minimizeCycles = function() {
    var CYCLE_REDUCTION = 1000;  // Amount to subtract from counters
    
    // Update all timer values first
    timer.updateTimer();
    if (srend.On) {
      srend.updateTimer();
    }
    if (self.dsks) {
      fdc.updateTimer();
    }
    
    // Calculate reduction amount
    var reduction = cpu.Cycles - CYCLE_REDUCTION;
    
    // Apply reduction to all components
    cpu.Cycles -= reduction;
    timer.cycles -= reduction;
    
    if (srend.On) {
      srend.cycles -= reduction;
    }
    
    if (self.dsks) {
      fdc.mCyc(reduction);
    }

    if (self.isAZBK && self.azbkController && self.azbkController.sound) {
      self.azbkController.sound.minimizeCycles(reduction);
    }

    if (self.nextIrqCycle !== undefined) {
      self.nextIrqCycle -= reduction;
    }
    videoFrameStartCycle -= reduction;
  };
  
  // =====================================================
  // Private Methods - ROM Loading
  // =====================================================
  
  /**
   * Load data into memory at specified address
   * @param {number} addr - Target memory address
   * @param {Array} romArray - ROM data array to load
   * @param {number} skip - Number of bytes to skip at start of array
   */
  function loadtomem(addr, romArray, skip) {
    var targetAddr = addr;
    var dataLength = romArray.length + skip;
    var sourceIndex = 0;
    
    while (sourceIndex < dataLength) {
      memory[targetAddr++] = romArray[sourceIndex++];
    }
  }
  
  /**
   * Load ROM at address 120000 (octal)
   * Used for BASIC, FOCAL, and MSTD ROMs
   * @param {Array} romData - ROM data to load
   */
  function load120000(romData) {
    loadtomem(ADDR_BASIC_ROM, romData, 0);
  }
  
  /**
   * Load ROM at address 160000 (octal)
   * Used for 4KB disk controller ROM
   * @param {Array} romData - ROM data to load
   */
  function load160000(romData) {
    loadtomem(ADDR_DISK_ROM, romData, 0);
  }
  
  /**
   * Load ROM at address 000000 (octal)
   * WARNING: Can overwrite RAM!
   * @param {Array} romData - ROM data to load
   */
  function load000000(romData) {
    loadtomem(0, romData, 0);
  }
  
  // =====================================================
  // Public Methods - ROM Loading
  // =====================================================
  
  /**
   * Load disk controller ROM
   * @param {Array} romData - Disk ROM data
   */
  this.loadDisksRom = function(romData) {
    load160000(romData);
  };
  
  /**
   * Load BK-0010 tests ROM (MSTD)
   * @param {Array} romData - Tests ROM data
   */
  this.loadTestsRom = function(romData) {
    loadtomem(ADDR_TESTS_ROM, romData, 0);
  };
  
  // =====================================================
  // Initialization
  // =====================================================
  
  /**
   * Initialize emulator base system
   * Sets up palette maps, plugins, and screen definitions
   */
  function init() {
    var i, j;
    var PALETTE_ENTRIES = 256;
    var BITS_PER_ENTRY = 8;
    var COLOR_PALETTES = 16;
    var COLORS_PER_PALETTE = 4;
    
    // Initialize black & white palette map (mode 0)
    // Each byte represents 8 pixels (1 bit per pixel)
    for (i = 0; i < PALETTE_ENTRIES; i++) {
      for (j = 0; j < BITS_PER_ENTRY; j++) {
        var index = (i << 3) + j;
        var pixelBit = (i >>> j) & 1;
        modePaletteMaps[index] = pixelBit ? [255, 255, 255] : [0, 0, 0];
      }
    }
    
    // Fill grayscale palette map (mode 1)
    fillMPMEntry(1, monoColorRGB, 0);
    
    // Fill all 16 color palette maps (modes 2-17)
    for (i = 0; i < COLOR_PALETTES; i++) {
      fillMPMEntry(2 + i, fullColorRGB, i * COLORS_PER_PALETTE);
    }
    
    // Register hardware plugins
    plugins.push(timer);
    plugins.push(keyboard);
    plugins.push(sregs);
    
    // Initialize screen definitions
    scrdefs();
  }
  
  /**
   * Initialize memory and load ROM files
   * Sets up memory mapping and loads all system ROMs
   */
  function memLoads0() {
    if (self.remap) {
      return;  // Skip if remapping is enabled
    }
    
    var i;
    var WRITABLE_PAGES = 4;           // First 4 pages are RAM (writable)
    var TOTAL_PAGES = 8;              // Total 8 pages in memory map
    
    // Setup memory mapping
    // Pages 0-3: RAM (readable & writable)
    // Pages 4-7: ROM (readable only)
    for (i = 0; i < TOTAL_PAGES; i++) {
      mmap_writeable[i] = (i < WRITABLE_PAGES);
      mmap_readable[i] = true;
      
      // Calculate base address for each page
      // Pages 0-3: 0x0000, 0x1000, 0x2000, 0x3000
      // Pages 4-7: 0x10000, 0x11000, 0x12000, 0x13000
      var baseOffset = (i > 3) ? RAM_SIZE : 0;
      var pageOffset = PAGE_SIZE * (i % 4);
      mmap[i] = baseOffset + pageOffset;
    }
    
    // Fill first 16KB of RAM with test pattern
    // This creates a recognizable pattern in memory for testing
    var RAM_INIT_SIZE = 16384;        // 16KB
    var PATTERN_CYCLE = 256;
    var PATTERN_RESET = 192;
    
    var value = 0;
    var flag = PATTERN_CYCLE;
    
    for (i = 0; i < RAM_INIT_SIZE; i++, flag--) {
      memory[i] = value;
      value = 0xFFFF - value;  // Invert pattern
      
      if (flag === PATTERN_RESET) {
        value = 0xFFFF - value;  // Re-invert
        flag = PATTERN_CYCLE;     // Reset counter
      }
    }
    
    // Load ROM files into mapped memory
    // All ROMs are loaded into extended memory area (above 64KB)
    
    // BK-0010 ROMs
    loadtomem(ADDR_MONITOR_ROM, monit10_data, 0);          // Monitor 8KB
    loadtomem(ADDR_BASIC_ROM, basic10_data, BASIC10_SKIP); // BASIC 24KB
    
    // BK-0011M ROMs
    loadtomem(ADDR_BK11M_OS, b11mbos_data, 0);    // OS 8KB
    loadtomem(ADDR_BK11M_EXT, b11mext_data, 0);   // Extension 8KB
    loadtomem(ADDR_BK11M_BASIC1, bas11m1_data, 0); // BASIC part 2, 8KB
    loadtomem(ADDR_BK11M_BASIC0, bas11m0_data, 0); // BASIC part 1, 16KB
    
    // Disk controller ROM (shared by BK-0010 and BK-0011M)
    loadtomem(ADDR_DISK_ROM, disk326_data, 0);    // Disk ROM 4KB

    // BK-0010 Tests ROM (MSTD)
    if (typeof tests10_data !== "undefined") {
      loadtomem(ADDR_TESTS_ROM, tests10_data, 0); // Tests ROM 8064 bytes
    }
  }
  
  /**
   * Update internal memory values
   * Re-reads and re-writes first 32KB of memory
   * Used to refresh internal state after memory mapping changes
   */
  this.updinternals = function() {
    var WORDS_TO_UPDATE = 0x8000;  // 32KB in words
    var WORD_SIZE = 2;
    
    for (var i = 0, addr = 0; i < WORDS_TO_UPDATE; i++, addr += WORD_SIZE) {
      this.readWord(addr, readDTO);
      this.writeWord(addr, readDTO.value);
    }
  };
  
  /**
   * Fill palette map entry for a video mode
   * Precalculates color values for fast rendering
   * 
   * @param {number} modeOffset - Mode number offset (0=BW, 1=gray, 2+=color)
   * @param {Array} colorMap - Color palette array (RGB triplets)
   * @param {number} paletteOffset - Offset into color map
   */
  function fillMPMEntry(modeOffset, colorMap, paletteOffset) {
    var i, j, k;
    var BYTES_PER_MODE = 256;
    var PIXELS_PER_BYTE = 8;
    var BITS_PER_PIXEL = 2;
    var PIXELS_PAIR = 2;
    
    // Calculate base offset in mode palette maps array
    var baseOffset = modeOffset << 11;  // × 2048
    
    // Process all 256 possible byte values
    for (i = 0; i < BYTES_PER_MODE; i++) {
      // Process pixel pairs (4 pairs per byte in 2-bit mode)
      for (j = 0; j < PIXELS_PER_BYTE; j += BITS_PER_PIXEL) {
        // Extract 2-bit color index
        var colorIndex = ((i >>> j) & 0x3) + paletteOffset;
        var color = colorMap[colorIndex];
        
        // Store color for pixel pair (for performance)
        for (k = 0; k < PIXELS_PAIR; k++) {
          modePaletteMaps[baseOffset++] = color;
        }
      }
    }
  }
  
  /**
   * Set video display mode
   * @param {number} mode - Video mode:
   *   0 = Black & White (1-bit per pixel)
   *   1 = Grayscale (4 gray levels, 2-bit per pixel)
   *   2+ = Color (16 palettes, 2-bit per pixel)
   */
  this.setVideoMode = function(mode) {
    videoMode = mode;
    scrdefs();  // Recalculate screen definitions
  };
  /**
   * Get current video mode
   * @returns {number} Current video mode (0=BW, 1=gray, 2+=color)
   */
  this.getVideoMode = function() {
    return videoMode;
  };
  
  // =====================================================
  // Public Methods - BK Model Configuration
  // =====================================================
  
  /**
   * Set base BK-0010 model (minimal configuration)
   * Monitor ROM only, no BASIC
   */
  this.setBase10Model = function() {
    self.isSMK512 = false;
    self.removeFloppies();
    memLoads0();
    is11M = false;
    
    var m = mmap;
    var r = mmap_readable;
    var w = mmap_writeable;
    
    // Setup memory mapping for base BK-0010
    m[2] = 8192;   // Page 2: 0x2000
    m[3] = 12288;  // Page 3: 0x3000
    m[4] = 65536;  // Page 4: Monitor ROM start
    
    // Only monitor ROM is readable, other ROM pages disabled
    r[4] = true;
    r[5] = false;
    r[6] = false;
    r[7] = false;
    
    // All ROM pages are not writable
    w[4] = false;
    w[5] = false;
    w[6] = false;
    w[7] = false;
    
    scrdefs();
    rom160length = 8064;  // ROM size for @160000
  };
  
  /**
   * Setup standard BK-0010 model with BASIC
   * Common initialization for BASIC and FOCAL models
   */
  function set10Model() {
    self.isSMK512 = false;
    self.isAZBK = false;
    self.removeFloppies();
    memLoads0();
    is11M = false;
    
    var m = mmap;
    var r = mmap_readable;
    var w = mmap_writeable;
    
    // Setup memory mapping for BK-0010 with BASIC
    m[2] = 8192;   // Page 2: 0x2000
    m[3] = 12288;  // Page 3: 0x3000
    m[4] = 65536;  // Page 4: Monitor ROM (0x10000)
    m[5] = 69632;  // Page 5: BASIC ROM part 1 (0x11000)
    m[6] = 73728;  // Page 6: BASIC ROM part 2 (0x12000)
    m[7] = 77824;  // Page 7: BASIC ROM part 3 (0x13000)
    
    // All ROM pages are readable
    r[4] = true;
    r[5] = true;
    r[6] = true;
    r[7] = true;
    
    // All ROM pages are not writable
    w[4] = false;
    w[5] = false;
    w[6] = false;
    w[7] = false;
    
    scrdefs();
    rom160length = 8064;
  }
  
  /**
   * Set BK-0010 model with BASIC interpreter
   */
  this.setBASIC10Model = function() {
    set10Model();
  };
  
  /**
   * Set BK-0010 model with FOCAL language and MSTD test ROM
   * FOCAL ROM replaces BASIC ROM, and MSTD Tests ROM is mapped at @160000
   */
  this.setFOCAL10Model = function() {
    set10Model();
    load120000(focal10_data);  // Load FOCAL instead of BASIC

    // В режиме FOCAL с блоком МСТД:
    // - Страница 5 (0o120000): FOCAL ROM (8KB)
    // - Страница 6 (0o140000): отсутствует (не доступна для чтения)
    // - Страница 7 (0o160000): MSTD Tests ROM (8064 байт до 0o177600)
    mmap[7] = ADDR_TESTS_ROM;
    mmap_readable[6] = false;
    mmap_writeable[6] = false;
    mmap_readable[7] = true;
    mmap_writeable[7] = false;
    rom160length = 8064;
  };
  
  /**
   * Set BK-0010 model with BASIC 2026 ROM
   * BASIC 2026 ROM replaces standard BASIC 10 ROM
   */
  this.setBASIC26Model = function() {
    set10Model();
    load120000(basic26_data);  // Load BASIC 2026 instead of BASIC 10
  };
  
  /**
   * Set BK-0010 model with floppy disk drive
   * Includes disk controller ROM and writeable buffer pages
   */
  this.setFDD10Model = function() {
    self.isSMK512 = false;
    memLoads0();
    is11M = false;
    
    var m = mmap;
    var r = mmap_readable;
    var w = mmap_writeable;
    
    // Setup memory mapping for BK-0010 with FDD
    m[2] = 8192;    // Page 2: 0x2000
    m[3] = 12288;   // Page 3: 0x3000
    m[4] = 65536;   // Page 4: Monitor ROM
    m[5] = 16384;   // Page 5: Disk buffer 1 (0x4000)
    m[6] = 20480;   // Page 6: Disk buffer 2 (0x5000)
    m[7] = 102400;  // Page 7: Disk ROM (0x19000)
    
    // All pages are readable
    r[4] = true;
    r[5] = true;
    r[6] = true;
    r[7] = true;
    
    // ROM pages not writable, but disk buffers are
    w[4] = false;   // Monitor ROM - read only
    w[5] = true;    // Disk buffer 1 - writable
    w[6] = true;    // Disk buffer 2 - writable
    w[7] = false;   // Disk ROM - read only
    
    rom160length = 4096;  // Disk ROM is 4KB
    scrdefs();
    self.addFloppies();   // Enable floppy disk support
  };
  
  /**
   * Setup standard BK-0011M model
   * Common initialization for BK-0011M configurations
   */
  function set11Model() {
    self.isSMK512 = false;
    self.isAZBK = false;
    memLoads0();
    is11M = true;
    paletteReg = 0;
    
    var m = mmap;
    var r = mmap_readable;
    var w = mmap_writeable;
    
    // Setup memory mapping for BK-0011M
    m[2] = 8192;    // Page 2: 0x2000
    m[3] = 12288;   // Page 3: 0x3000
    m[4] = 90112;   // Page 4: BASIC part 2 (0x16000)
    m[5] = 86016;   // Page 5: Extension ROM (0x15000)
    m[6] = 81920;   // Page 6: OS ROM (0x14000)
    m[7] = 102400;  // Page 7: Disk ROM (0x19000)
    
    // All ROM pages are readable
    r[4] = true;
    r[5] = true;
    r[6] = true;
    r[7] = true;
    
    // All ROM pages are not writable
    w[4] = false;
    w[5] = false;
    w[6] = false;
    w[7] = false;
    
    rom160length = 4096;
    scrdefs();
  }

  this.set11Model = set11Model;
  this.set10Model = set10Model;

  /**
   * Установка конфигурации БК-0011М с интерпретатором Бейсик (без FDD)
   */
  this.setBASIC11Model = function () {
    self.isSMK512 = false;
    self.removeFloppies();
    memLoads0();
    is11M = true;
    paletteReg = 0;
    scrollReg = 0;

    var m = mmap;
    var r = mmap_readable;
    var w = mmap_writeable;

    // Настройка карты памяти для БК-0011М с Бейсиком (без FDD)
    m[2] = 8192;    // Страница 2: 0x2000
    m[3] = 12288;   // Страница 3: 0x3000
    m[4] = 90112;   // Страница 4: Бейсик ч.2 (0x16000)
    m[5] = 86016;   // Страница 5: ПЗУ расширения БОС (0x15000)
    m[6] = 81920;   // Страница 6: ПЗУ БОС (0x14000)
    m[7] = 0;       // Страница 7: не отображается без контроллера дисковода

    r[4] = true;
    r[5] = true;
    r[6] = true;
    r[7] = false;   // Страница 7 не доступна для чтения (нет ПЗУ FDD)

    w[4] = false;
    w[5] = false;
    w[6] = false;
    w[7] = false;

    rom160length = 0;
    scrdefs();
  };

  /**
   * Set BK-0011M model with floppy disk drive
   * Enables floppy disk support on BK-0011M
   */
  this.setFDD11Model = function() {
    self.isSMK512 = false;
    set11Model();
    self.addFloppies();   // Enable floppy disk support
  };

  /**
   * Установка конфигурации компьютера с контроллером СМК-512 (АльтПро)
   * Поддерживает 512 КБ ДОЗУ, контроллер НГМД и IDE НЖМД
   * @param {boolean} isBK11M - Признак модели БК-0011М (false для БК-0010)
   */
  this.setSMK512Model = function(isBK11M) {
    if (isBK11M) {
      set11Model();
    } else {
      set10Model();
    }
    self.isSMK512 = true;
    self.isAZBK = false;

    // Создание менеджеров СМК при необходимости
    if (!self.smkMemory) {
      self.smkMemory = new SmkMemoryManager(self);
    }
    self.smkMemory.init(true);

    if (!self.smkIde) {
      self.smkIde = new SmkIdeController();
    }
    self.smkIde.init(true);

    rom160length = 4096;
    scrdefs();
    self.addFloppies(); // Включаем FDD
  };

  /**
   * Установка конфигурации компьютера с контроллером-расширителем AZBK (MAXIOL AZ)
   * Поддерживает 32 МБ ОЗУ, 16 окон маппера, блочные диски D0..D31, BIOS Setup
   * @param {boolean} isBK11M - Признак модели БК-0011М (false для БК-0010-01)
   */
  this.setAZBKModel = function(isBK11M) {
    if (isBK11M) {
      set11Model();
    } else {
      set10Model();
    }
    self.isSMK512 = false;
    self.isAZBK = true;

    if (!self.azbkController) {
      self.azbkController = new AzbkController(self);
    }
    self.azbkController.resetCold();

    if (srend && self.azbkController.sound) {
      srend.azbkSound = self.azbkController.sound;
    }
    self.setCovoxMode(COVOX_OFF);

    scrdefs();
  };
  
  // =====================================================
  // I/O Port Addresses (octal notation in comments)
  // =====================================================
  
  var PORT_IO_STATUS = 65484;      // @177660 - I/O status register
  var PORT_SYSTEM_REG = 65486;     // @177662 - System register
  var PORT_SCROLL = 65460;         // @177664 - Scroll register
  var PORT_PALETTE = 65458;        // @177662 - Palette register (BK-11M only)
  
  // Memory page constants
  var ROM_PAGE = 7;                // Page 7 is ROM area
  var PAGE_SIZE_BITS = 13;         // 8KB pages (2^13)
  var PAGE_MASK = 0x1FFF;          // Mask for offset within page
  var ADDR_MASK = 65535;           // 16-bit address mask
  var WORD_ALIGN_MASK = 0xFFFE;    // Align to word boundary
  
  // System register flags
  var SYSREG_TAPE_BIT = 32;        // Tape signal bit
  var SYSREG_KEY_BIT = 64;         // Keyboard bit
  var SYSREG_BK11M_BITS = 49280;   // BK-11M specific bits
  var SYSREG_BK10_BITS = 32912;    // BK-0010 specific bits
  
  var ROM_BASE_ADDR = 57344;       // Base address for ROM check
  
  // =====================================================
  // Public Methods - Memory Access
  // =====================================================
  
  /**
   * Read 16-bit word from memory or I/O port
   * 
   * @param {number} addr - Address to read from (16-bit)
   * @param {QBusReadDTO} result - Result object to store value
   * @returns {boolean} True if read succeeded
   */
  this.readWord = function(addr, result) {
    var ia = addr & ADDR_MASK;                          // Internal address (16-bit)

    // Поддержка контроллера-расширителя AZBK
    if (self.isAZBK && self.azbkController) {
      // 1. Системные регистры AZBK (177160..177370, 177550)
      if (self.azbkController.isSystemRegister(ia)) {
        return self.azbkController.readRegister(ia, result);
      }

      // 2. Чтение регистра 177716 (БК-11М маппер / адрес старта bSEL1 + статус клавиатуры)
      if (ia === 65486) {
        var azVal = self.azbkController.az716Out() & 0xFFFF;
        var keyBit = keyboard.getKeyDown() ? 0 : SYSREG_KEY_BIT;
        result.value = (azVal & ~0o160) | keyBit | SYSREG_TAPE_BIT;
        return true;
      }

      // 3. Чтение регистров 177130 / 177132 (КНГМД / СМК-512)
      if (ia === 65112) { // 177130
        result.value = self.azbkController.regCopy177130 & 0xFFFF;
        return true;
      }
      if (ia === 65114) { // 177132
        result.value = 0;
        return true;
      }

      // 4. Окна маппера памяти AZBK (000000..176777)
      if (self.azbkController.isAddressIntercepted(ia)) {
        if (self.azbkController.readWordFromMemory(ia, result)) {
          return true;
        }
      }
    }

    // Поддержка контроллера СМК-512
    if (self.isSMK512) {
      // 1. Регистры IDE жесткого диска (177740..177756)
      if (self.smkIde && (ia >= 0o177740 && ia <= 0o177756)) {
        return self.smkIde.readWord(addr, result);
      }

      // 2. Регистры 177130 и 177132 в режиме All (020) читаются из ДОЗУ
      if ((ia === 65112 || ia === 65114) && self.smkMemory && self.smkMemory.isModeAll()) {
        return self.smkMemory.readWord(addr, result);
      }

      // 3. Адресное пространство ДОЗУ и ПЗУ СМК (100000..177777)
      if (ia >= 0o100000 && self.smkMemory) {
        if (self.smkMemory.readWord(addr, result)) {
          return true;
        }
        if (result.value === -1) {
          return false; // Ошибка шины при попытке чтения отключенного ПЗУ/ОЗУ
        }
      }
    }

    var page = ia >>> PAGE_SIZE_BITS;                   // Calculate page number (0-7)
    var pageOffset = (ia & PAGE_MASK) >>> 1;            // Offset within page (in words)
    var mappedAddr = mmap[page] + pageOffset;           // Physical memory address
    
    // Read from regular memory (pages 0-6)
    if (page < ROM_PAGE) {
      if (mmap_readable[page]) {
        result.value = memory[mappedAddr] & 0xFFFF >>> 0;
        return true;
      }
      return false;  // Страница не доступна для чтения (Bus Error / Trap 4)
    }
    
    // Check if any plugin device handles this address
    for (var pli in plugins) {
      var plugin = plugins[pli];
      var baseAddr = plugin.getBaseAddress();
      
      if (baseAddr <= ia) {
        var wordOffset = (ia - baseAddr) >>> 1;
        if (wordOffset < plugin.getNumWords()) {
          return plugin.readWord(addr, result);
        }
      }
    }
    
    // Read from ROM page (if readable)
    if (mmap_readable[ROM_PAGE] && (ia < ROM_BASE_ADDR + rom160length)) {
      result.value = memory[mappedAddr] & 0xFFFF >>> 0;
      return true;
    }
    
    // Handle I/O ports (word-aligned addresses)
    var portAddr = (ia & WORD_ALIGN_MASK) >>> 0;
    
    // I/O status register (joystick input)
    if (portAddr === PORT_IO_STATUS) {
      result.value = (ioreadreg | joystick.getIO()) & 0xFFFF >>> 0;
      return true;
    }
    
    // System status register (tape, keyboard, model bits)
    if (portAddr === PORT_SYSTEM_REG) {
      var tape = SYSREG_TAPE_BIT;
      var keyBit = keyboard.getKeyDown() ? 0 : SYSREG_KEY_BIT;
      var modelBits = is11M ? SYSREG_BK11M_BITS : SYSREG_BK10_BITS;
      
      result.value = tape | keyBit | modelBits;
      return true;
    }
    
    // Scroll register
    if (portAddr === PORT_SCROLL) {
      result.value = scrollReg;
      return true;
    }
    
    return false;  // Address not handled
  };

  /**
   * Read 16-bit word from memory (simplified version)
   * Helper method that returns value directly instead of using DTO
   * 
   * @param {number} addr - Address to read from
   * @returns {number} Word value at address
   */
  this.readWORD = function(addr) {
    var dto = QBusReadDTO(-1);
    this.readWord(addr, dto);
    return dto.value;
  };
  
  /**
   * Write byte to memory as word (PDP-11 byte write emulation)
   * 
   * On PDP-11, byte writes actually write the full word with one byte modified.
   * - Even addresses (bit 0 = 0): write to low byte
   * - Odd addresses (bit 0 = 1): write to high byte
   * 
   * @param {number} addr - Address to write to
   * @param {number} data - Data to write (byte value)
   * @returns {boolean} True if write succeeded
   */
  this.writeByteAsWord = function(addr, data) {
    var ia = addr & ADDR_MASK;
    var page = ia >>> PAGE_SIZE_BITS;
    var pageOffset = (ia & PAGE_MASK) >>> 1;
    var mappedAddr = mmap[page] + pageOffset;
    
    // Determine which byte to modify based on address LSB
    var isEvenAddr = ((ia & 1) === 0);
    var oldWord = 0;
    if (self.isAZBK && self.azbkController && self.azbkController.isAddressIntercepted(ia)) {
      var azDTO = { value: 0 };
      if (self.azbkController.readWordFromMemory(ia & 0xFFFE, azDTO)) {
        oldWord = azDTO.value;
      }
    } else if (self.isSMK512 && self.smkMemory && ia >= 0o100000) {
      var rDTO = { value: 0 };
      if (self.smkMemory.readWord(ia & 0xFFFE, rDTO)) {
        oldWord = rDTO.value;
      } else if (rDTO.value === -1) {
        return false;
      } else {
        oldWord = memory[mappedAddr] || 0;
      }
    } else {
      oldWord = memory[mappedAddr] || 0;
    }
    
    var newWord;
    if (isEvenAddr) {
      // Even address: modify low byte
      newWord = (oldWord & 0xFF00) | (data & 0xFF);
    } else {
      // Odd address: modify high byte
      newWord = (oldWord & 0x00FF) | (data & 0xFF00);
    }
    
    // Update pixel if this is video memory
    if (ia < 0o100000) {
      updatepixel(mappedAddr, newWord);
    }

    // Поддержка контроллера-расширителя AZBK
    if (self.isAZBK && self.azbkController) {
      if (self.azbkController.isSystemRegister(ia)) {
        var curDTO = { value: 0 };
        if (self.azbkController.readRegister(ia & 0xFFFE, curDTO)) {
          var oldW = curDTO.value;
          var newW = isEvenAddr ? ((oldW & 0xFF00) | (data & 0xFF))
                                : ((oldW & 0x00FF) | (data & 0xFF00));
          return self.azbkController.writeRegister(ia & 0xFFFE, newW);
        }
      }

      if (ia === 65486) { // 177716
        var old716 = self.azbkController.regCopy177716;
        var new716 = isEvenAddr ? ((old716 & 0xFF00) | (data & 0xFF))
                                : ((old716 & 0x00FF) | (data & 0xFF00));
        self.azbkController.az716In(new716);
        if (self.azbkController.sound) {
          self.azbkController.sound.legacyWrite716(new716);
        }
      }

      if (ia === 65112 || ia === 65113) { // 177130
        var old130 = self.azbkController.regCopy177130;
        var new130 = isEvenAddr ? ((old130 & 0xFF00) | (data & 0xFF))
                                : ((old130 & 0x00FF) | (data & 0xFF00));
        self.azbkController.az130In(new130);
        return true;
      }

      if (ia === 65114 || ia === 65115) { // 177132
        return true;
      }

      if (self.azbkController.isAddressIntercepted(ia)) {
        return self.azbkController.writeWordToMemory(ia & 0xFFFE, newWord);
      }
      var byteVal = isEvenAddr ? (data & 0xFF) : ((data >>> 8) & 0xFF);
      self.azbkController.dropLegacyShadowMap(ia, byteVal, true);
    }
    
    // Поддержка контроллера СМК-512
    if (self.isSMK512) {
      if (ia === 65112 || ia === 65113) {
        var oldCtrl = self.smkMemory ? self.smkMemory.lastControlReg : 0;
        var merged = (ia === 65112) ? ((oldCtrl & 0xFF00) | (data & 0xFF))
                                    : ((oldCtrl & 0x00FF) | (data & 0xFF00));
        return self.writeWord(65112, merged);
      }

      if (self.smkIde && (ia >= 0o177740 && ia <= 0o177756)) {
        return self.smkIde.writeWord(addr & 0xFFFE, newWord);
      }

      if (self.smkMemory && self.smkMemory.isHltMode() && (ia >= 0o177000)) {
        self.smkMemory.shadowWrite(addr & 0xFFFE, newWord);
      }

      if (ia >= 0o100000 && ia < 0o177000 && self.smkMemory) {
        if (self.smkMemory.isSegmentIntercepted(addr)) {
          return self.smkMemory.writeWord(addr & 0xFFFE, newWord);
        }
      }
    }
    
    // Write to regular memory pages (0-6)
    if (page < ROM_PAGE) {
      if (mmap_writeable[page]) {
        memory[mappedAddr] = newWord;
        return true;
      }
      return false;  // Page not writable
    }
    
    // Handle I/O ports (word-aligned)
    var portAddr = (ia & WORD_ALIGN_MASK) >>> 0;
    
    // Palette register (BK-11M only)
    if (is11M && (portAddr === PORT_PALETTE)) {
      catchUpScanlines();
      if (isEvenAddr) {
        paletteReg = (paletteReg & 0xFF00) | (data & 0xFF);
      } else {
        paletteReg = (paletteReg & 0xFF) | (data & 0xFF00);
      }
      
      updateScreenParams(false);
      return true;
    }

    for (var /*QBusSlave*/ pli in plugins) {
      var plugin = plugins[pli];    
      var base = plugin.getBaseAddress();
      if (base <= ia) {
        if ((ia-base)/2 < plugin.getNumWords())
        {
          return plugin.writeByteAsWord(addr, data);
        }
      }
    }

    if ((mmap_writeable[7] != 0) && (ia < 57344 + rom160length))
    {
      memory[mappedAddr] = newWord;
      return true;
    }
    
    // I/O write register (sound output port)
    if (portAddr === PORT_IO_STATUS) {
      if (isEvenAddr) {
        // Low byte write - handle sound devices
        synth_guess |= SOUND_AY8910_OR_COVOX;
        
        if (srend.On) {
          srend.updateTimer();
          
          // «Менестрель»: восстановить полное слово шины (старший байт из iowritereg)
          if (menstrEnabled) {
            menstr.writePort((iowritereg & 0xFF00) | (data & 0xFF));
          }
          
          var curCycle = (typeof cpu !== 'undefined' && cpu && typeof cpu.Cycles === 'number') ? cpu.Cycles : 0;
          var isAYActive = ayRegLatched || (curCycle > 0 && lastAYLatchCycle > 0 && (curCycle - lastAYLatchCycle) < 200000 && curCycle >= lastAYLatchCycle);

          // Handle Covox DAC output
          if (self.isAZBK && self.azbkController && self.azbkController.sound) {
            self.azbkController.sound.legacyWrite714(data);
          } else if (covoxEnabled) {
            if (isAYActive) {
              // Запись предназначается AY-8910 (активна рутина AY плеера) — изолируем от ЦАП Covox
              ayRegLatched = false;
            } else {
              if (covoxSmart) {
                // Smart mode: check for significant changes
                var COVOX_CHANGE_THRESHOLD = 8;
                var change = ((iowritereg ^ data) & 0xFF) >>> 0;
                
                if (change !== COVOX_CHANGE_THRESHOLD && covoxByte) {
                  srend.updateCovox(data);
                }
                covoxByte = true;
              } else {
                // Direct mode: always update
                srend.updateCovox(data);
              }
            }
          }
          
          // Handle AY-8910 sound chip
          // Записываем данные в регистры AY всегда, чтобы чипы оставались синхронизированы
          var invertedData = ((data ^ 255) & 255) >>> 0;
          synth.writeReg(invertedData);
        }
        
        iowritereg = (iowritereg & 0xFF00) | (data & 0xFF);
      } else {
        // High byte write
        // «Менестрель»: восстановить полное слово шины (младший байт из iowritereg)
        if (menstrEnabled && srend.On) {
          menstr.writePort((data & 0xFF00) | (iowritereg & 0xFF));
        }
        iowritereg = (iowritereg & 0xFF) | (data & 0xFF00);
      }
      return true;
    }
    
    // System register (speaker bit, etc.)
    var SPEAKER_BIT = 0x40;
    
    if (ia === 65486) {
      // Low byte of system register
      syswritereg = (syswritereg & 0xFF00) | (data & 0xFF);
      
      if (srend.On) {
        srend.updateBit(data & SPEAKER_BIT);
      }
      synth_guess |= SOUND_SPEAKER;
      return true;
    }
    
    if (ia === 65487) {
      // High byte of system register
      syswritereg = (syswritereg & 0xFF) | (data & 0xFF00);
      return true;
    }
    
    // Scroll register
    if (portAddr === PORT_SCROLL) {
      catchUpScanlines();
      if (isEvenAddr) {
        scrollReg = (scrollReg & 0xFF00) | (data & 0xFF);
      } else {
        scrollReg = (scrollReg & 0xFF) | (data & 0xFF00);
      }
      updateScreenParams(false);
      return true;
    }

    // Блок ИРПС (176650 octal = 64936)
    if (portAddr === 64936) {
      if (isEvenAddr) {
        write176650 = (write176650 & 0xFF00) | (data & 0xFF);
      } else {
        write176650 = (write176650 & 0xFF) | (data & 0xFF00);
      }
      return true;
    }
    
    // Если активен СМК в режиме HALT, свободные адреса 177000..177777 принимаются теневым ОЗУ (RPLY)
    if (self.isSMK512 && self.smkMemory && self.smkMemory.isHltMode() && (ia >= 0o177000)) {
      return true;
    }
    
    return false;  // Address not handled
  };
  
  /**
   * Write single byte to memory
   * Converts byte write to word write with proper masking
   * 
   * @param {number} addr - Address to write to
   * @param {number} data - Byte value to write
   * @returns {boolean} True if write succeeded
   */
  this.writeByte = function(addr, data) {
    var byteValue = data & 0xFF >>> 0;
    var isOddAddr = (addr & 1);
    
    // Convert to word write:
    // - Even address: write byte to low 8 bits, set high 8 bits to 0xFF
    // - Odd address: write byte to high 8 bits, set low 8 bits to 0xFF
    var wordData = isOddAddr ? ((byteValue << 8) | 0xFF) : (byteValue | 0xFF00);
    
    return this.writeByteAsWord(addr, wordData);
  };
  
  /**
   * Read single byte from memory
   * Reads word and extracts appropriate byte based on address
   * 
   * @param {number} addr - Address to read from
   * @param {QBusReadDTO} result - Result object to store value
   * @returns {boolean} True if read succeeded
   */
  this.readByte = function(addr, result) {
    var success = this.readWord(addr, result);
    
    // Extract appropriate byte based on address LSB
    if (addr & 1) {
      // Odd address: use high byte
      result.value = (result.value >>> 8);
    }
    
    // Mask to byte value
    result.value = (result.value & 0xFF);
    
    return success;
  };

  /**
   * Write 16-bit word to memory or I/O port
   * 
   * @param {number} addr - Address to write to (word-aligned recommended)
   * @param {number} data - Word value to write
   * @returns {boolean} True if write succeeded
   */
  this.writeWord = function(addr, data) {
    var ia = addr & ADDR_MASK;
    var page = ia >>> PAGE_SIZE_BITS;
    var pageOffset = (ia & PAGE_MASK) >>> 1;
    var mappedAddr = mmap[page] + pageOffset;
    var wordData = data & 0xFFFF >>> 0;
    
    // Update pixel if this is video memory
    if (ia < 0o100000) {
      updatepixel(mappedAddr, wordData);
    }
    
    // Поддержка контроллера-расширителя AZBK
    if (self.isAZBK && self.azbkController) {
      if (self.azbkController.isSystemRegister(ia)) {
        return self.azbkController.writeRegister(ia & 0xFFFE, wordData);
      }

      if (ia === 65486) { // 177716
        self.azbkController.az716In(wordData);
        if (self.azbkController.sound) {
          self.azbkController.sound.legacyWrite716(wordData);
        }
      }

      if (ia === 65112) { // 177130
        self.azbkController.az130In(wordData);
        return true;
      }

      if (ia === 65114) { // 177132
        return true;
      }

      if (self.azbkController.isAddressIntercepted(ia)) {
        return self.azbkController.writeWordToMemory(ia & 0xFFFE, wordData);
      }
      self.azbkController.dropLegacyShadowMap(ia, wordData, false);
    }
    
    // Поддержка контроллера СМК-512
    if (self.isSMK512) {
      // 1. Запись в регистр 177130 (строб переключения режимов СМК + КНГМД)
      if (ia === 65112) {
        if (self.smkMemory) {
          self.smkMemory.writeControlRegister(wordData);
        }
        for (var pli in plugins) {
          var plugin = plugins[pli];
          var baseAddr = plugin.getBaseAddress();
          if (baseAddr <= ia && ((ia - baseAddr) >>> 1) < plugin.getNumWords()) {
            plugin.writeWord(addr, wordData);
          }
        }
        return true;
      }

      // 2. Регистры IDE жесткого диска (177740..177756)
      if (self.smkIde && (ia >= 0o177740 && ia <= 0o177756)) {
        return self.smkIde.writeWord(addr, wordData);
      }

      // 3. Теневая запись в сегмент 7 в режимах HALT (177000..177777)
      if (self.smkMemory && self.smkMemory.isHltMode() && (ia >= 0o177000)) {
        self.smkMemory.shadowWrite(addr, wordData);
      }

      // 4. Запись в ДОЗУ СМК (100000..176777)
      if (ia >= 0o100000 && ia < 0o177000 && self.smkMemory) {
        if (self.smkMemory.isSegmentIntercepted(addr)) {
          return self.smkMemory.writeWord(addr, wordData);
        }
      }
    }
    
    // Write to regular memory pages (0-6)
    if (page < ROM_PAGE) {
      if (mmap_writeable[page]) {
        memory[mappedAddr] = wordData;
        return true;
      }
      return false;  // Page not writable
    }
    
    // Handle I/O ports (word-aligned)
    var portAddr = (ia & WORD_ALIGN_MASK) >>> 0;
    
    // Palette register (BK-11M only)
    if (is11M && (portAddr === PORT_PALETTE)) {
      catchUpScanlines();
      paletteReg = wordData;
      updateScreenParams(false);
      return true;
    }
    
    // Check if any plugin device handles this address
    for (var pli in plugins) {
      var plugin = plugins[pli];
      var baseAddr = plugin.getBaseAddress();
      
      if (baseAddr <= ia) {
        var wordOffset = (ia - baseAddr) >>> 1;
        if (wordOffset < plugin.getNumWords()) {
          return plugin.writeWord(addr, wordData);
        }
      }
    }
    
    // Write to ROM page 7 (if writable - rare, but allowed)
    if (mmap_writeable[ROM_PAGE] && (ia < ROM_BASE_ADDR + rom160length)) {
      memory[mappedAddr] = wordData;
      return true;
    }
    
    // I/O write register (sound output)
    if (portAddr === PORT_IO_STATUS)
    {
      if (srend.On) {
        srend.updateTimer();
        
        var curCycle = (typeof cpu !== 'undefined' && cpu && typeof cpu.Cycles === 'number') ? cpu.Cycles : 0;
        lastAYLatchCycle = curCycle;
        ayRegLatched = true;
        
        // Handle Covox DAC
        if (self.isAZBK && self.azbkController && self.azbkController.sound) {
          self.azbkController.sound.legacyWrite714(wordData);
        }
        
        // «Менестрель»: декодирование выводов приставки из слова шины (latch nWR внутри)
        if (menstrEnabled) {
          menstr.writePort(wordData);
        }

        // Handle AY-8910 / TurboSound sound chip (set register index / chip switch)
        // Синхронизируем состояние AY всегда для стабильного автодетекта и плавного переключения звуковых карт
        if (synth.writeWord) {
          synth.writeWord(wordData);
        } else {
          var invertedData = ((wordData ^ 255) & 255) >>> 0;
          synth.setRegIndex(invertedData & 0x0F);
        }
        if (synth.detected2xAY) {
          synth_guess |= SOUND_TURBOSOUND | SOUND_AY8910_OR_COVOX;
        }
      }
      
      iowritereg = wordData;
      return true;
    }
    
    // System register (with memory bank switching for BK-11M)
    if (portAddr === PORT_SYSTEM_REG)
    {
      var BANK_SWITCH_BIT = 0x800;  // Bit 11 enables bank switching
      var BANK_SELECT_MASK = 0x1B;  // Bank selection bits
      
      // BK-11M memory bank switching
      if (is11M && ((wordData & BANK_SWITCH_BIT) !== 0)) {
        var w = mmap_writeable;
        var r = mmap_readable;
        var m = mmap;
        
        var bankSelect = wordData & BANK_SELECT_MASK;
        
        if (bankSelect) {
          // ROM banks selected
          w[4] = false;
          w[5] = false;
          
          if (bankSelect & 1) {
            // BASIC part 1
            r[4] = true;
            r[5] = true;
            m[4] = 94208;  // BASIC part 1, page 1
            m[5] = 98304;  // BASIC part 1, page 2
          } else if (bankSelect & 0x12) {
            // BASIC part 2 + Extension (биты 1 или 4: ПЗУ Бейсика 11М и расширения)
            r[4] = true;
            r[5] = true;
            m[4] = 90112;  // BASIC part 2
            m[5] = 86016;  // Extension ROM
          } else {
            // No ROM selected
            r[4] = false;
            r[5] = false;
          }
        } else {
          // RAM banks selected (writable)
          w[4] = true;
          w[5] = true;
          r[4] = true;
          r[5] = true;
          
          // Calculate bank address from bits 8-10
          var bank45 = (wordData >>> 8) & 7;
          bank45 = ((bank45 ^ 6) >>> 0) << PAGE_SIZE_BITS;
          m[4] = bank45;
          m[5] = bank45 + PAGE_SIZE;
        }
        
        // Calculate pages 2-3 address from bits 12-14
        var bank23 = (wordData >>> 12) & 7;
        bank23 = ((bank23 ^ 6) >>> 0) << PAGE_SIZE_BITS;
        m[2] = bank23;
        m[3] = bank23 + PAGE_SIZE;
      } else {
        // Normal system register write (BK-0010 or no banking)
        syswritereg = wordData;
        
        if (srend.On) {
          var SPEAKER_BIT = 0x40;
          srend.updateBit(wordData & SPEAKER_BIT);
        }
      }
      
      return true;
    }
    
    // Scroll register
    var SCROLL_MASK = 0x2FF;  // 10-bit scroll value
    
    if (portAddr === PORT_SCROLL) {
      catchUpScanlines();
      scrollReg = wordData & SCROLL_MASK;
      updateScreenParams(false);
      return true;
    }

    // Блок ИРПС (176650 octal = 64936)
    if (portAddr === 64936) {
      write176650 = wordData;
      return true;
    }
    
    // Если активен СМК в режиме HALT, свободные адреса 177000..177777 принимаются теневым ОЗУ (RPLY)
    if (self.isSMK512 && self.smkMemory && self.smkMemory.isHltMode() && (ia >= 0o177000)) {
      return true;
    }
    
    return false;  // Address not handled
  };

  // =====================================================
  // Public Methods - Q-Bus Interface
  // =====================================================
  
  /**
   * Get base address for Q-Bus device
   * @returns {number} Base address (0 for this device)
   */
  this.getBaseAddress = function() {
    return 0;
  };
  
  /**
   * Get number of words in Q-Bus device address space
   * @returns {number} Number of words (0 for this device)
   */
  this.getNumWords = function() {
    return 0;
  };
  
  // =====================================================
  // Public Methods - Interrupts
  // =====================================================
  
  /**
   * Check if any plugin device has pending interrupt
   * @returns {boolean} True if interrupt is pending
   */
  this.gotInterrupt = function() {
    // «Менестрель» режим «5»: фронт OUT2 правого таймера -> вход ПРТ
    if (menstrEnabled && menstr.prtPendingFlag()) return true;
    for (var pli in plugins) {
      var plugin = plugins[pli];
      if (plugin.gotInterrupt()) return true;
    }
    return false;
  }

  /**
   * Get interrupt vector from plugin device
   * @returns {number} Interrupt vector number, or -1 if none
   */
  this.interruptVector = function() {
    // Вектор ПРТ «Менестрели» — адрес 0o100: в соглашении CPU trap(64) даёт
    // ячейку вектора 0o100 (64 & 0xFFFC = 64 = 0o100)
    if (menstrEnabled && menstr.prtPendingFlag()) {
      menstr.consumePrt();
      return 64;
    }
    for (var pli in plugins) {
      var plugin = plugins[pli];
      if (plugin.gotInterrupt()) {
        return plugin.interruptVector();
      }
    }
    return -1;  // No interrupt
  };
  
  /**
   * Reset all plugin devices and sound system
   */
  this.reset = function() {
    // Reset all plugin devices
    for (var pli in plugins) {
      var plugin = plugins[pli];
      plugin.reset();
    }
    
    if (self.isSMK512) {
      if (self.smkMemory) self.smkMemory.init(false);
      if (self.smkIde) self.smkIde.init(false);
    }
    
    if (self.isAZBK && self.azbkController) {
      self.azbkController.onReset();
    }
    
    // Clear sound renderer
    srend.clear(1);
    ayRegLatched = false;
    lastAYLatchCycle = 0;
    if (synth.reset) {
      synth.reset();
    }
    menstr.reset();

    // Сброс счетчика кадрового прерывания 50 Гц (81920 тактов для БК-11М, 59904 для БК-10)
    self.nextIrqCycle = self.getVsyncPeriod();
    self.startVideoFrame(0);
  };
  
  /**
   * Process IRQ (Interrupt Request)
   * On BK-11M, triggers CPU interrupt if timer is enabled
   */
  this.irq = function() {
    var azbkTimer = (self.isAZBK && self.azbkController && self.azbkController.is50HzTimerEnabled && self.azbkController.is50HzTimerEnabled());
    if ((is11M && timerEnabled()) || azbkTimer) {
      cpu.irq();
    }
  };
  
  /**
   * Check if timer interrupts are enabled
   * Timer is controlled by bit 14 of palette register on BK-11M
   * @returns {boolean} True if timer enabled
   */
  function timerEnabled() {
    var TIMER_ENABLE_BIT = 0x4000;  // Bit 14
    return ((paletteReg & TIMER_ENABLE_BIT) === 0);  // Active low
  }
  
  // =====================================================
  // Public Methods - Sound Configuration
  // =====================================================
  
  // Covox modes
  var COVOX_OFF = 0;
  var COVOX_DIRECT = 1;
  var COVOX_SMART = 2;
  
  /**
   * Set Covox DAC mode
   * @param {number} mode - Covox mode:
   *   0 = Off
   *   1 = Direct mode (always update)
   *   2 = Smart mode (filter small changes)
   */
  this.setCovoxMode = function(mode) {
    switch (mode) {
      case COVOX_OFF:
        covoxSmart = false;
        covoxEnabled = false;
        break;
        
      case COVOX_SMART:
        covoxSmart = true;
        covoxEnabled = true;
        break;
        
      case COVOX_DIRECT:
      default:
        covoxSmart = false;
        covoxEnabled = true;
        break;
    }
    
    // Update sound renderer
    srend.covox = covoxEnabled;
  };

  // =====================================================
  // Display Rendering Functions
  // =====================================================
  
  var PIXELS_PER_WORD = 16;      // 16 pixels per memory word
  var PIXELS_PER_BYTE = 8;       // 8 pixels per byte
  var BYTES_PER_PIXEL = 4;       // RGBA format
  var ALPHA_CHANNEL = 255;       // Fully opaque
  
  /**
   * Update pixel data in canvas buffer when memory changes
   * Converts word value to 16 pixels using current palette
   * 
   * @param {number} memAddr - Memory address that changed
   * @param {number} wordValue - New word value
   */
  function updatepixel(memAddr, wordValue) {
    // Отрисовка выполняется через быстрый построчный рендерер с растровой точностью
  }

  // Screen constants
  var SCREEN_WIDTH = 512;        // Canvas width in pixels
  var SCREEN_HEIGHT = 256;       // Canvas height in pixels
  var SCREEN_PIXELS = 131072;    // Total pixels (512×256)
  var SCROLL_OFFSET = 40;        // Scroll adjustment
  var SCROLL_WRAP = 0xFF;        // Scroll wrap mask
  var PIXELS_PER_LINE = 32;      // Words per scan line
  var VIDEO_MEMORY_WRAP = 8191;  // Video memory wrap mask (8KB)
  var BLACK_COLOR = [0, 0, 0];   // Black pixel color

  /**
   * Инициализация native framebuffer canvas (512×256) и буфера ImageData при необходимости
   */
  function ensureCanvas() {
    if (!CS) {
      if (typeof document !== 'undefined') {
        CS = document.createElement("canvas");
        CS.width = SCREEN_WIDTH;
        CS.height = SCREEN_HEIGHT;
      }
    }
    if (!CS) return false;
    if (!CX) {
      CX = CS.getContext('2d', { willReadFrequently: true });
    }
    if (!gDATA && CX) {
      gDATA = CX.getImageData(0, 0, SCREEN_WIDTH, SCREEN_HEIGHT);
    }
    return (CX !== null && gDATA !== null);
  }

  /**
   * Обновление таймингов развёртки луча в зависимости от модели и частоты процессора
   */
  function updateVideoTiming() {
    if (is11M) {
      // БК-0011М: тактовая частота ЦП 4 МГц, 256 тактов на строку.
      // 50 строк верхнего гашения = 12800 тактов (калибровка для идеального попадания
      // переключения палитр в межстрочные черные промежутки).
      CYCLES_PER_LINE = 256;
      VBLANK_LINES = 50;
      VBLANK_CYCLES = 50 * 256; // 12800 тактов
    } else {
      // БК-0010: тактовая частота ЦП 3 МГц, 192 такта на строку.
      CYCLES_PER_LINE = 192;
      VBLANK_LINES = 50;
      VBLANK_CYCLES = 50 * 192; // 9600 тактов
    }
  }

  /**
   * Получить период кадрового прерывания 50 Гц в тактах процессора
   * @returns {number} 80000 тактов для БК-0011М (4 МГц / 50 Гц), 60000 тактов для БК-0010 (3 МГц / 50 Гц)
   */
  this.getVsyncPeriod = function() {
    return is11M ? 80000 : 60000;
  };

  /**
   * Начать новый видеокадр (вызывается при срабатывании 50 Гц прерывания / VBLANK)
   * @param {number} startCycle - Такты процессора в момент начала кадра
   */
  this.startVideoFrame = function(startCycle) {
    videoFrameStartCycle = (typeof startCycle !== 'undefined') ? startCycle : cpu.Cycles;
    lastRenderedLine = -1;
    updateVideoTiming();
  };

  /**
   * Вычислить текущую строку растра (0..255), которую сканирует луч.
   * Возвращает -1, если луч находится в верхнем кадровом гашении (VBLANK).
   * @returns {number} Номер строки (0..255) или -1 в VBLANK
   */
  function getBeamScanline() {
    var elapsed = cpu.Cycles - videoFrameStartCycle;
    if (elapsed < VBLANK_CYCLES) {
      return -1; // В кадровом гашении VBLANK (до начала видимой строки 0)
    }
    var line = ((elapsed - VBLANK_CYCLES) / CYCLES_PER_LINE) | 0;
    return line > 255 ? 255 : line;
  }
  this.getBeamScanline = getBeamScanline;

  /**
   * Отрисовать диапазон строк растра (включительно)
   * @param {number} fromLine - Начальная строка (0..255)
   * @param {number} toLine - Конечная строка (0..255)
   */
  function renderScanlineRange(fromLine, toLine) {
    if (!ensureCanvas()) return;
    if (fromLine < 0) fromLine = 0;
    if (toLine > 255) toLine = 255;
    if (fromLine > toLine) return;

    var gData = gDATA.data;
    var scrollBase = (scrollReg + SCROLL_OFFSET) & SCROLL_WRAP;
    var isShortScreen = (Limit === 2048); // 64 строки (разряд 9 регистра 177664 = 0)
    
    for (var line = fromLine; line <= toLine; line++) {
      var dstOffset = line * 2048; // 512 пикселей * 4 байта (RGBA) = 2048 байт
      
      if (isShortScreen && line >= 64) {
        // Режим 1/4 экрана (64 строки) — нижние строки черные
        for (var b = 0; b < 2048; b += 4) {
          gData[dstOffset + b] = 0;
          gData[dstOffset + b + 1] = 0;
          gData[dstOffset + b + 2] = 0;
          gData[dstOffset + b + 3] = ALPHA_CHANNEL;
        }
        continue;
      }
      
      var lineWordOffset = ((scrollBase + line) & SCROLL_WRAP) << 5;
      
      for (var w = 0; w < 32; w++) {
        var memAddr = Base + ((lineWordOffset + w) & VIDEO_MEMORY_WRAP);
        var wordValue = memory[memAddr] & 0xFFFF;
        
        // Младший байт (8 пикселей)
        var lowByte = wordValue & 0xFF;
        var palOffset = Cmap + (lowByte << 3);
        for (var q = 0; q < 8; q++) {
          var color = modePaletteMaps[palOffset++];
          gData[dstOffset++] = color[0];
          gData[dstOffset++] = color[1];
          gData[dstOffset++] = color[2];
          gData[dstOffset++] = ALPHA_CHANNEL;
        }
        
        // Старший байт (8 пикселей)
        var highByte = wordValue >>> 8;
        palOffset = Cmap + (highByte << 3);
        for (q = 0; q < 8; q++) {
          var color = modePaletteMaps[palOffset++];
          gData[dstOffset++] = color[0];
          gData[dstOffset++] = color[1];
          gData[dstOffset++] = color[2];
          gData[dstOffset++] = ALPHA_CHANNEL;
        }
      }
    }
  }

  /**
   * Ленивый догон строк до текущего положения луча (Catch-Up)
   * Вызывается перед изменением видеорегистров (палитра, скролл, видеостраница)
   */
  function catchUpScanlines() {
    if (!ensureCanvas()) return;
    
    var currentLine = getBeamScanline();
    if (currentLine <= lastRenderedLine) {
      return;
    }
    
    var fromLine = (lastRenderedLine < 0) ? 0 : (lastRenderedLine + 1);
    var toLine = (currentLine > 255) ? 255 : (currentLine - 1);
    
    if (toLine >= fromLine && toLine >= 0) {
      renderScanlineRange(fromLine, toLine);
      lastRenderedLine = toLine;
    }
  }

  /**
   * Дорисовать оставшиеся строки до конца кадра (строка 255)
   */
  this.endVideoFrame = function() {
    if (ensureCanvas()) {
      var fromLine = (lastRenderedLine < 0) ? 0 : (lastRenderedLine + 1);
      if (fromLine <= 255) {
        renderScanlineRange(fromLine, 255);
      }
      lastRenderedLine = 255;
    }

    // Синхронизация звука (SoundRenderer) в конце кадра, если активен
    if (srend.On) {
      srend.updateTimer();
    }

    // Синхронизация блиттера AZBK в конце кадра
    if (this.isAZBK && this.azbkController && this.azbkController.blitter) {
      this.azbkController.blitter.onFrameVsync();
    }

    // Синхронизация звука AZBK (DMA Sound) в конце кадра
    if (this.isAZBK && this.azbkController && this.azbkController.sound) {
      this.azbkController.sound.onFrame();
    }
  };

  this.videoSource = 'auto'; // 'auto' | 'bk' | 'azbk'

  /**
   * Установить источник вывода видео: 'auto' | 'bk' | 'azbk'
   * @param {string} src
   * @returns {string}
   */
  this.setVideoSource = function(src) {
    if (src === 'bk' || src === 'azbk' || src === 'auto') {
      self.videoSource = src;
    }
    return self.videoSource;
  };

  /**
   * Проверить, активен ли в данный момент вывод расширенного экрана AZBK
   * @returns {boolean}
   */
  this.isAzbkScreenActive = function() {
    if (!this.isAZBK || !this.azbkController || !this.azbkController.video) {
      return false;
    }
    if (this.videoSource === 'azbk') {
      return true;
    }
    if (this.videoSource === 'bk') {
      return false;
    }
    // 'auto'
    var azVideo = this.azbkController.video;
    if (azVideo.isExtendedModeActive() && azVideo.videoMode >= 2) {
      azVideo.renderFrame(this.azbkController.ram);
      return (typeof azVideo.hasVisiblePixels === 'function') ? azVideo.hasVisiblePixels() : true;
    }
    return false;
  };

  /**
   * Update canvas with current graphics data
   * Pushes image data to native framebuffer and triggers display pipeline
   */
  this.updCanvas = function() {
    var showAZBK = this.isAzbkScreenActive();

    if (showAZBK) {
      var azVideo = this.azbkController.video;
      azVideo.renderFrame(this.azbkController.ram);
      var azImg = azVideo.getImageData();
      if (typeof window !== 'undefined' && window.displayRenderer && window.displayRenderer.isReady) {
        window.displayRenderer.present(azImg);
      }
      return;
    }

    if (CX && gDATA) {
      CX.putImageData(gDATA, 0, 0);
    }
    if (typeof window !== 'undefined' && window.displayRenderer && window.displayRenderer.isReady) {
      window.displayRenderer.present(gDATA);
    }
  };

  /**
   * Получить native framebuffer canvas (512×256)
   * @returns {HTMLCanvasElement}
   */
  this.getFramebufferCanvas = function() {
    ensureCanvas();
    return CS;
  };

  /**
   * Получить сырые данные native framebuffer ImageData (512×256)
   * @returns {ImageData}
   */
  this.getFramebufferImageData = function() {
    ensureCanvas();
    return gDATA;
  };
  
  /**
   * Cycle through video modes (BW → Gray → Color → BW...)
   * Triggered by special key combination
   */
  this.cycleVideomodes = function() {
    var VIDEO_MODES_COUNT = 3;
    videoMode = (videoMode + 1) % VIDEO_MODES_COUNT;
    scrdefs();
  };
  
  /**
   * Calculate screen parameters based on current video mode and registers
   * @param {boolean} redrawAll - If true, force full screen redraw
   */
  function updateScreenParams(redrawAll) {
    // Calculate color map offset based on model and mode
    if (!is11M) {
      // BK-0010: simple mode selection
      Cmap = videoMode << 11;  // × 2048
    } else {
      // BK-0011M: uses palette register
      if (videoMode === 0) {
        Cmap = 0;  // Black & white mode
      } else {
        // Color/gray mode: extract palette from palette register
        var paletteIndex = (paletteReg >>> 8) & 0xF;
        Cmap = (2 + paletteIndex) << 11;  // × 2048
      }
    }
    
    // Calculate video memory base address
    var ALT_BASE_BIT = 0x8000;  // Bit 15 selects alternate base
    var DEFAULT_BASE = 8192;    // Normal video base (Page 6)
    var ALT_BASE = 57344;       // Alternate video base (BK-11M Page 5)
    
    if (is11M && ((paletteReg & ALT_BASE_BIT) === 0)) {
      Base = ALT_BASE;
    } else {
      Base = DEFAULT_BASE;
    }
    
    // Calculate screen limit (64 or 256 lines)
    var LIMIT_BIT = 0x200;  // Bit 9 selects 256-line mode
    var lines = ((scrollReg & LIMIT_BIT) === 0) ? 64 : 256;
    Limit = lines << 5;  // × 32 (words per line)
    
    // Calculate scroll position
    scrollPos = ((scrollReg + SCROLL_OFFSET) & SCROLL_WRAP) * PIXELS_PER_LINE;
    
    if (redrawAll) {
      renderScanlineRange(0, 255);
      lastRenderedLine = 255;
    }
  }

  function scrdefs() {
    updateScreenParams(true);
    self.DRAW();
  }
  
  function copyFramebufferFast() {
    renderScanlineRange(0, 255);
    lastRenderedLine = 255;
  }
  
  /**
   * Draw entire screen from BK video memory to canvas
   * Main rendering function - converts BK video memory to HTML5 canvas
   * 
   * @returns {number} 1 if successful, 0 if canvas not ready
   */
  this.DRAW = function() {
    if (!ensureCanvas()) {
      return 0;
    }
    updateScreenParams(false);
    renderScanlineRange(0, 255);
    lastRenderedLine = 255;
    this.updCanvas();
    return 1;
  };
  
  // =====================================================
  // Fake Tape Emulation
  // Simulates loading from magnetic tape (only BIN files)
  // =====================================================
  
  /**
   * Fast BIN file loader for BK-0010
   * Bypasses monitor ROM routines for faster loading
   */
  this.LoadBinFast = function() {
    var r = cpu.regs;
    
    // Setup CPU registers for fast load
    r[0] = 32;      // R0
    r[1] = 208;     // R1 - load address pointer
    r[2] = 65535;   // R2 - 0xFFFF
    r[3] = 33242;   // R3
    r[4] = 77;      // R4
    r[5] = 39998;   // R5 - tape routine address
    r[6] = 502;     // R6 - stack pointer
    r[7] = 39998;   // R7 - program counter
    
    cpu.setPSW(136);  // Set processor status word
    
    // Write load parameters to memory
    self.writeWord(208, 3);   // Load command
    self.writeWord(210, 0);   // Start address
    
    // Execute tape loader
    self.TapeBinLoader();
    
    // Set PC to entry point from vector
    r[7] = this.readWORD(180);
  };
  
  // Таблица символов КОИ-8 для декодирования русских имен файлов оверлеев
  var KOI8R_CYRILLIC = [
    'ю', 'а', 'б', 'ц', 'д', 'е', 'ф', 'г', 'х', 'и', 'й', 'к', 'л', 'м', 'н', 'о',
    'п', 'я', 'р', 'с', 'т', 'у', 'ж', 'в', 'ь', 'ы', 'з', 'ш', 'э', 'щ', 'ч', 'ъ',
    'Ю', 'А', 'Б', 'Ц', 'Д', 'Е', 'Ф', 'Г', 'Х', 'И', 'Й', 'К', 'Л', 'М', 'Н', 'О',
    'П', 'Я', 'Р', 'С', 'Т', 'У', 'Ж', 'В', 'Ь', 'Ы', 'З', 'Ш', 'Э', 'Щ', 'Ч', 'Ъ'
  ];

  function decodeKoi8(bytes) {
    var str = "";
    for (var i = 0; i < bytes.length; i++) {
      var b = bytes[i];
      if (b >= 0xC0 && b <= 0xFF) {
        str += KOI8R_CYRILLIC[b - 0xC0];
      } else if (b >= 0x20 && b <= 0x7E) {
        str += String.fromCharCode(b);
      }
    }
    return str.trim();
  }

  this.TapeBinLoader = function() {
    var pc = cpu.regs[7];
    var is11M = self.isM && self.isM();

    // 1. Начальная загрузка через команду Монитора 'M' (prep == true)
    if (self.FakeTape.prep && pc === (is11M ? 55692 : 39998)) {
      var i, r = cpu.regs;
      var p = is11M ? r[0] : r[1];
      var dto = new QBusReadDTO(-1); 
      var d = self.FakeTape.bytes;
      
      self.writeByte(is11M ? 42 : p + 1, 4);
      
      if (!self.readByte(p, dto)) return;
      var oper = dto.value & 0xFF >>> 0;
      if (oper == (is11M ? 1 : 3)) {
        if (!self.readWord(p + 2, dto)) return;
        var addr = dto.value;
        if (addr == 0) {
          addr = (d[0] | (d[1] << 8)) & 0xFFFF >>> 0;
        }
        self.FakeTape.startAddr = addr;
    
        console.log("[Virtual Tape] Reading initial file " + self.FakeTape.filename +
                    " at address 0" + addr.toString(8));
    
        var size = (d[2] | (d[3] << 8)) & 0xFFFF >>> 0;
          
        for (i = 0; i < size && (4 + i) < d.length; i++) {
          self.writeByte(addr + i, d[4 + i]);
        }
   
        if (is11M) {
          self.writeWord(p + 24, addr);
          self.writeWord(p + 26, size);
        } else {
          self.writeWord(p + 22, addr);
          self.writeWord(p + 24, size);
          self.writeWord(180, addr);
          self.writeWord(182, size);
          self.writeByte(0o301, 0); // Системная ячейка 0301 (ошибка магнитофона БК-0010)
        }
          
        var b, fill = false;
        var requestedName = "";
        for (i = 0; i < 16; i++) {
          if (!self.readByte(p + 6 + i, dto)) return;
          b = dto.value & 0xFF >>> 0;
          if (b >= 33 && b <= 126) {
            requestedName += String.fromCharCode(b);
          }
          if (fill || (b == 0)) {
            fill = true;
            b = 32;
          }
          self.writeByte(p + (is11M ? 28 : 26) + i, b);
        }

        // Если имя не было набрано (пустое), подставляем реальное имя файла из FakeTape
        if (requestedName.length === 0 && self.FakeTape.filename) {
          var cleanTapeName = self.FakeTape.filename.replace(/^.*[\\\/]/, '').replace(/\.(bin|cod|foc|zip)$/i, '').replace(/[^A-Za-z0-9_\-\.]/g, '').toUpperCase().substring(0, 16);
          for (i = 0; i < 16; i++) {
            var ch = (i < cleanTapeName.length) ? cleanTapeName.charCodeAt(i) : 32;
            self.writeByte(p + 6 + i, ch);
            self.writeByte(p + (is11M ? 28 : 26) + i, ch);
          }
        }
          
        self.writeByte(p + 1, 0);
        if (!is11M) {
          self.writeByte(0o301, 0);
        }
    
        self.readWord(r[6], dto);
        r[7] = dto.value & 0xFFFF >>> 0;
        r[6] = (r[6] + 2) & 0xFFFF >>> 0;
    
        self.FakeTape.prep = false;

        // Позиционируем ленту на следующий файл после основного
        if (self.FakeTape.archiveList && self.FakeTape.archiveList.length) {
          var mainName = (self.FakeTape.filename || "").replace(/^.*[\\\/]/, '').toUpperCase();
          var foundIdx = -1;
          for (var k = 0; k < self.FakeTape.archiveList.length; k++) {
            if (self.FakeTape.archiveList[k].name.toUpperCase() === mainName) {
              foundIdx = k;
              break;
            }
          }
          self.FakeTape.tapeIndex = (foundIdx >= 0) ? (foundIdx + 1) : 1;
        }
      }
      return;
    }

    // 2. Дозагрузка оверлея из процедуры ПЗУ (0116640 = 40352 для БК-0010, 0154614 = 55692 для БК-0011М)
    if (pc === (is11M ? 55692 : 40352)) {
      if (self.handleTapeEMT36(false)) {
        // Возврат через реальный стек (RTS PC) вместо фиксированного адреса ПЗУ (40392 / 0116710)
        var dto = new QBusReadDTO(-1);
        self.readWord(cpu.regs[6], dto);
        cpu.regs[7] = dto.value & 0xFFFF >>> 0;
        cpu.regs[6] = (cpu.regs[6] + 2) & 0xFFFF >>> 0;
      }
    }
  };

  /**
   * Декодирование заголовка ленточного блока из WAV-записи (8-битные сэмплы, ~21.4/25 кГц).
   * Нужен для фоллбэка для файлов без встроенного заголовка [адрес][размер] (например SPACEW.CAT):
   * адрес и размер загрузки лежат в заголовке ленточной записи.
   * Формат дорожки: лидирующие узкие импульсы, затем биты парами импульсов
   * (второй импульс пары широкий = 1), байты LSB-first. Структура блока:
   * [адрес 2 LE][размер 2 LE][имя 16 байт NUL-дополнение][данные][контрольная сумма 2 LE].
   * @param {Uint8Array|Array} wavData - данные WAV-файла
   * @param {string} blockName - имя блока (до 16 символов, дополнение выполняется внутри)
   * @returns {{addr: number, size: number}|null} заголовок или null, если не найден
   */
  this.findTapeWavHeader = function(wavData, blockName) {
    // Поиск начала данных WAV (chunk "data")
    var dataStart = -1;
    for (var i = 0; i + 8 <= wavData.length; i++) {
      if (wavData[i] === 0x64 && wavData[i + 1] === 0x61 &&
          wavData[i + 2] === 0x74 && wavData[i + 3] === 0x61) {
        dataStart = i + 8;
        break;
      }
    }
    if (dataStart < 0) {
      return null;
    }

    // Пульсы: последовательности сэмплов выше уровня 127
    var pulses = [];
    var k = dataStart;
    while (k < wavData.length) {
      if (wavData[k] > 127) {
        var width = 0;
        while (k < wavData.length && wavData[k] > 127) {
          k++;
          width++;
        }
        pulses.push(width);
      } else {
        k++;
      }
    }

    // Пропуск лидирующих (узких) импульсов до первого широкого (начало данных)
    var startIdx = 0;
    while (startIdx < pulses.length && pulses[startIdx] < 4) {
      startIdx++;
    }
    if (startIdx >= pulses.length) {
      return null;
    }

    // Биты: каждый бит — пара импульсов, широкий второй импульс пары = 1
    var bits = [];
    for (var pi = startIdx; pi + 1 < pulses.length; pi += 2) {
      bits.push(pulses[pi + 1] >= 4 ? 1 : 0);
    }

    // Шаблон имени блока: 16 байт с дополнением NUL, каждый байт LSB-first
    var pat = [];
    for (var bi = 0; bi < 16; bi++) {
      var ch = bi < blockName.length ? blockName.charCodeAt(bi) : 0;
      for (var bit = 0; bit < 8; bit++) {
        pat.push((ch >> bit) & 1);
      }
    }

    // Имя блока ищется в начале дорожки: заголовок идёт сразу после sync-импульсов.
    // Ограничение поиска не даёт совсть с содержимым данных в середине файла.
    var nameBit = -1;
    var searchLimit = Math.min(bits.length - pat.length, 4096);
    for (var b = 0; b <= searchLimit; b++) {
      var matched = true;
      for (var j = 0; j < pat.length; j++) {
        if (bits[b + j] !== pat[j]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        nameBit = b;
        break;
      }
    }
    if (nameBit < 32) {
      return null;
    }

    // Байт, начинающийся с указанной позиции (LSB-first)
    var byteAt = function(bitIdx) {
      var v = 0;
      for (var j = 0; j < 8; j++) {
        v |= bits[bitIdx + j] << j;
      }
      return v;
    };

    // Непосредственно перед именем лежат [адрес lo][адрес hi][размер lo][размер hi] (LE)
    var size = byteAt(nameBit - 16) | (byteAt(nameBit - 8) << 8);
    var addr = byteAt(nameBit - 32) | (byteAt(nameBit - 24) << 8);
    if (addr === 0 || size === 0) {
      return null;
    }
    return { addr: addr, size: size };
  };

  /**
   * Обработка чтения с магнитофона (EMT 36) для многофайловых игр и оверлеев (*.ovl)
   * @param {boolean} isDirectEmt - Вызвано напрямую из инструкции EMT (до прерывания)
   * @returns {boolean} true, если операция успешно эмулирована
   */
  this.handleTapeEMT36 = function(isDirectEmt) {
    if (!self.FakeTape || !self.FakeTape.archiveList || self.FakeTape.archiveList.length <= 1) {
      return false;
    }

    var is11M = self.isM && self.isM();
    var r = cpu.regs;
    var p = is11M ? r[0] : r[1];
    var dto = new QBusReadDTO(-1);

    // Читаем код операции из блока параметров
    if (!self.readByte(p, dto)) return false;
    var oper = dto.value & 0xFF;
    if (oper !== (is11M ? 1 : 3)) {
      return false;
    }

    // Если вызов напрямую из инструкции EMT (до прерывания), эмулируем аппаратный вход EMT:
    // на стек CPU помещаются PSW, затем PC возврата
    if (isDirectEmt) {
      var currentPsw = (cpu.getPSW ? cpu.getPSW() : 0) & 0xFFFF;
      var returnPc = r[7] & 0xFFFF;

      // SP -= 2, [SP] = PSW
      r[6] = (r[6] - 2) & 0xFFFF >>> 0;
      self.writeWord(r[6], currentPsw);

      // SP -= 2, [SP] = PC
      r[6] = (r[6] - 2) & 0xFFFF >>> 0;
      self.writeWord(r[6], returnPc);
    }

    // Читаем запрашиваемый адрес загрузки
    if (!self.readWord(p + 2, dto)) return false;
    var reqAddr = dto.value & 0xFFFF;

    // Читаем запрашиваемое имя файла (16 байт)
    var nameBytes = [];
    for (var i = 0; i < 16; i++) {
      if (!self.readByte(p + 6 + i, dto)) return false;
      nameBytes.push(dto.value & 0xFF);
    }

    var rawStr = "";
    for (var i = 0; i < 16; i++) {
      if (nameBytes[i] >= 0x20 && nameBytes[i] <= 0x7E) {
        rawStr += String.fromCharCode(nameBytes[i]);
      }
    }
    rawStr = rawStr.trim();
    var koiStr = decodeKoi8(nameBytes);

    var list = self.FakeTape.archiveList;
    function isCandidate(f) {
      if (!f || !f.name || !f.data || f.data.length < 4) return false;
      var up = f.name.toUpperCase();
      // Исключаем документацию, картинки и аудио, не являющиеся образами для БК
      if (up.endsWith('.TXT') || up.endsWith('.DOC') || up.endsWith('.MD') ||
          up.endsWith('.PNG') || up.endsWith('.JPG') || up.endsWith('.JPEG') ||
          up.endsWith('.GIF') || up.endsWith('.BMP') || up.endsWith('.WAV') ||
          up.endsWith('.MP3') || up.endsWith('.HTML') || up.endsWith('.HTM') ||
          up.endsWith('.CSS') || up.endsWith('.JS') || up.endsWith('.JSON') ||
          up.endsWith('.URL') || up.endsWith('.NFO') || up.endsWith('.DIZ')) {
        return false;
      }
      return true;
    }

    var candidates = [];
    for (var k = 0; k < list.length; k++) {
      if (isCandidate(list[k])) {
        candidates.push({ file: list[k], originalIndex: k });
      }
    }
    if (candidates.length === 0) return false;

    var chosenFile = null;
    var chosenIndex = -1;

    var isNameEmpty = (rawStr.length === 0 && koiStr.length === 0);
    if (isNameEmpty) {
      // Имя не указано — берем следующий оверлей по порядку ленты
      var curTapeIdx = self.FakeTape.tapeIndex || 1;
      for (var c = 0; c < candidates.length; c++) {
        if (candidates[c].originalIndex >= curTapeIdx) {
          chosenFile = candidates[c].file;
          chosenIndex = candidates[c].originalIndex;
          break;
        }
      }
      if (!chosenFile && candidates.length > 0) {
        chosenFile = candidates[0].file;
        chosenIndex = candidates[0].originalIndex;
      }
    } else {
      // Поиск по имени: точное совпадение, без расширения, с .OVL/.BIN, по номеру
      var searchNames = [];
      if (rawStr.length > 0) searchNames.push(rawStr.toUpperCase());
      if (koiStr.length > 0 && koiStr.toUpperCase() !== rawStr.toUpperCase()) {
        searchNames.push(koiStr.toUpperCase());
      }

      for (var s = 0; s < searchNames.length && !chosenFile; s++) {
        var sName = searchNames[s];

        // 1. Точное совпадение
        for (var c = 0; c < candidates.length; c++) {
          if (candidates[c].file.name.toUpperCase() === sName) {
            chosenFile = candidates[c].file;
            chosenIndex = candidates[c].originalIndex;
            break;
          }
        }

        // 2. Без расширения
        if (!chosenFile) {
          for (var c = 0; c < candidates.length; c++) {
            var cNoExt = candidates[c].file.name.replace(/\.[^.]+$/, '').toUpperCase();
            if (cNoExt === sName) {
              chosenFile = candidates[c].file;
              chosenIndex = candidates[c].originalIndex;
              break;
            }
          }
        }

        // 3. С добавлением .OVL или .BIN
        if (!chosenFile) {
          for (var c = 0; c < candidates.length; c++) {
            var cName = candidates[c].file.name.toUpperCase();
            if (cName === sName + '.OVL' || cName === sName + '.BIN') {
              chosenFile = candidates[c].file;
              chosenIndex = candidates[c].originalIndex;
              break;
            }
          }
        }

        // 4. Поиск по цифре (например, 'СЕРИЯ 1' -> 'BRUCE1.OVL')
        if (!chosenFile) {
          var matchDigits = sName.match(/\d+/);
          if (matchDigits) {
            var digitStr = matchDigits[0];
            for (var c = 0; c < candidates.length; c++) {
              if (candidates[c].file.name.indexOf(digitStr) >= 0) {
                chosenFile = candidates[c].file;
                chosenIndex = candidates[c].originalIndex;
                break;
              }
            }
          }
        }
      }

      // 5. Запасной вариант — следующий по ленте
      if (!chosenFile) {
        var curTapeIdx = self.FakeTape.tapeIndex || 1;
        for (var c = 0; c < candidates.length; c++) {
          if (candidates[c].originalIndex >= curTapeIdx) {
            chosenFile = candidates[c].file;
            chosenIndex = candidates[c].originalIndex;
            break;
          }
        }
        if (!chosenFile && candidates.length > 1) {
          chosenFile = candidates[1].file;
          chosenIndex = candidates[1].originalIndex;
        }
      }
    }

    /**
     * Сообщить ROM'у об ошибке чтения с магнитофона и выполнить возврат RTI
     * @returns {boolean} true - операция обработана
     */
    function tapeLoadFailed() {
      if (is11M) {
        self.writeByte(42, 4); // Ошибка БК-0011М
        if (cpu.setPSW && cpu.getPSW) {
          cpu.setPSW(cpu.getPSW() | 1); // Установка флага Carry
        }
        if (isDirectEmt) {
          // Установка флага Carry в сохраненном PSW на стеке
          self.readWord((r[6] + 2) & 0xFFFF, dto);
          self.writeWord((r[6] + 2) & 0xFFFF, dto.value | 1);
        }
      } else {
        self.writeByte(p + 1, 4); // Код ошибки в блоке параметров
        self.writeByte(0o301, 4); // Системная ячейка 0301 (ошибка магнитофона БК-0010)
      }

      if (isDirectEmt) {
        // Семантика возврата RTI: восстанавливаем PC и PSW со стека
        self.readWord(r[6], dto);
        r[7] = dto.value & 0xFFFF >>> 0;
        r[6] = (r[6] + 2) & 0xFFFF >>> 0;

        self.readWord(r[6], dto);
        if (cpu.setPSW) {
          cpu.setPSW(dto.value & 0xFFFF >>> 0);
        }
        r[6] = (r[6] + 2) & 0xFFFF >>> 0;
      }
      return true;
    }

    if (!chosenFile || !chosenFile.data || chosenFile.data.length < 4) {
      return tapeLoadFailed();
    }

    self.FakeTape.tapeIndex = chosenIndex + 1;

    var d = chosenFile.data;
    var fileStartAddr = (d[0] | (d[1] << 8)) & 0xFFFF;
    var fileSize = (d[2] | (d[3] << 8)) & 0xFFFF;
    var dataOffset = 4;

    // Файл без валидного заголовка [адрес][размер] (например SPACEW.CAT у игры Space Wars на Basic-2026):
    // адрес и размер берём из заголовка ленточного блока в WAV-дубликате того же архива
    var headerValid = fileSize > 0 && (fileSize + 4) <= d.length;
    if (!headerValid) {
      // Ищем в архиве WAV-дубликат для заголовка: сначала "имя.расширение.WAV" (SPACEW.CAT.wav), затем "имя.WAV" (SPACEW.wav)
      var wavNames = [chosenFile.name, chosenFile.name.replace(/\.[^.]+$/, '')]
        .map(function(n) { return n.toUpperCase() + ".WAV"; });
      var wavData = null;
      for (var wk = 0; wk < list.length && !wavData; wk++) {
        if (list[wk].name && wavNames.indexOf(list[wk].name.toUpperCase()) >= 0) {
          wavData = list[wk].data;
        }
      }
      var wavHeader = wavData ?
        self.findTapeWavHeader(wavData, chosenFile.name.toUpperCase().substring(0, 16)) : null;
      if (!wavHeader) {
        return tapeLoadFailed();
      }
      fileStartAddr = wavHeader.addr;
      fileSize = wavHeader.size;
      dataOffset = 0;
    }
    var targetAddr = (reqAddr === 0) ? fileStartAddr : reqAddr;

    console.log("[Virtual Tape] EMT 36 loaded: " + chosenFile.name +
                " to address 0" + targetAddr.toString(8) + " (" + fileSize + " bytes)" +
                (dataOffset === 0 ? " [header from WAV]" : ""));

    for (var i = 0; i < fileSize && (dataOffset + i) < d.length; i++) {
      self.writeByte((targetAddr + i) & 0xFFFF, d[dataOffset + i]);
    }

    if (is11M) {
      self.writeWord(p + 24, targetAddr);
      self.writeWord(p + 26, fileSize);
      self.writeByte(p + 1, 0);
      self.writeByte(42, 0);
      if (cpu.setPSW && cpu.getPSW) {
        cpu.setPSW(cpu.getPSW() & ~1); // Сброс Carry
      }
      if (isDirectEmt) {
        // Сброс флага Carry в сохраненном на стеке PSW
        self.readWord((r[6] + 2) & 0xFFFF, dto);
        self.writeWord((r[6] + 2) & 0xFFFF, dto.value & ~1);
      }
      var outName = chosenFile.name.replace(/\.[^.]+$/, '').toUpperCase();
      for (var i = 0; i < 16; i++) {
        var charCode = i < outName.length ? outName.charCodeAt(i) : 32;
        self.writeByte(p + 28 + i, charCode);
      }
    } else {
      // Для БК-0010 блок параметров имеет размер ровно 22 байта (p+0..p+21).
      // Адрес и длина возвращаются только в системных ячейках 0264 и 0266 (180 и 182),
      // а статус операции пишется в p+1 и системную ячейку 0301.
      // Запись по смещениям p+22, p+24, p+26 недопустима для БК-0010, так как затирает
      // память и исполняемый код программы!
      self.writeWord(180, targetAddr); // Системная ячейка 0264
      self.writeWord(182, fileSize);   // Системная ячейка 0266
      self.writeByte(p + 1, 0);        // Успех (код 0) в блоке параметров
      self.writeByte(0o301, 0);        // Системная ячейка 0301 = 0 (Успех БК-0010)
      cpu.regs[5] = (targetAddr + fileSize) & 0xFFFF; // Указатель за конец файла
      // Резидентный загрузчик BABY ULTIMATE читает адрес загрузки из выходного
      // слота p+22 (первое слово после 22-байтного блока параметров) и по нему
      // решает, что загрузка удалась; у .ovl-игр за блоком сразу идёт код, поэтому
      // пишем в слот только если он свободен (ноль) — тогда для них поведение
      // прежнее, а BABY ULTIMATE получает свой адрес.
      var outSlot = { value: 0 };
      self.readWord(p + 22, outSlot);
      if ((outSlot.value >>> 0) === 0 || (outSlot.value >>> 0) === (targetAddr & 0xFFFF)) {
        self.writeWord(p + 22, targetAddr);
      }
    }

    if (isDirectEmt) {
      // Семантика возврата RTI:
      // 1) PC = [SP], SP += 2 (если OVL затёр [SP], берется новое значение из стека)
      // 2) PSW = [SP], SP += 2
      self.readWord(r[6], dto);
      r[7] = dto.value & 0xFFFF >>> 0;
      r[6] = (r[6] + 2) & 0xFFFF >>> 0;

      self.readWord(r[6], dto);
      if (cpu.setPSW) {
        cpu.setPSW(dto.value & 0xFFFF >>> 0);
      }
      r[6] = (r[6] + 2) & 0xFFFF >>> 0;
    }

    return true;
  };
  
  // =====================================================
  // Public Methods - ROM Loading from Files
  // =====================================================
  
  // ROM size thresholds for auto-detection
  var ROM_SIZE_4KB = 5000;   // Disk controller ROM (< 5KB)
  var ROM_SIZE_8KB = 9000;   // BASIC/FOCAL ROM (< 9KB)
  
  /**
   * Load ROM file and auto-detect type by size
   * Can load BASIC, FOCAL, disk controller, or custom ROMs
   * 
   * @param {string} name - ROM filename (for identification)
   * @param {Array} data - ROM data bytes
   */
  this.loadROM = function(name, data) {
    var dataLength = data.length;
    
    // Convert byte array to 16-bit word array (little-endian)
    var wordCount = dataLength >> 1;  // Divide by 2
    var wordArray = new Uint16Array(wordCount);
    var byteIndex = 0;
    
    for (var i in wordArray) {
      var lowByte = data[byteIndex++];
      var highByte = data[byteIndex++];
      wordArray[i] = lowByte + (highByte << 8);
    }
    
    // Auto-detect ROM type by size and load accordingly
    if (dataLength < ROM_SIZE_4KB) {
      // Small ROM (< 5KB): Disk controller ROM
      // Setup BK-0011M and load at @160000
      set11Model();
      load160000(wordArray);
    }
    else if (dataLength < ROM_SIZE_8KB) {
      // Medium ROM (5-9KB): BASIC or FOCAL
      // Setup BK-0010 and load at @120000
      set10Model();
      load120000(wordArray);
    }
    else {
      // Large ROM (> 9KB): Custom ROM
      // Setup BK-0011M and load at @000000 (can overwrite RAM!)
      set11Model();
      load000000(wordArray);
    }
  };
  
  // =====================================================
  // Public Methods - Floppy Disk Drive Support
  // =====================================================
  
  // Jump instruction addresses for BK-0010 disk driver patch
  var DISK_PATCH_ADDR1 = 40960;   // @120000 (octal) - JMP instruction location
  var DISK_PATCH_ADDR2 = 40962;   // @120002 (octal) - Jump target address
  var JMP_OPCODE = 95;            // PDP-11 JMP @#addr instruction opcode
  var DISK_DRIVER_ADDR = 57344;   // @160000 (octal) - Disk driver entry point

  /**
   * Disable floppy disk drive support
   * Removes FDC from plugins, resets drives, and clears dsks flag
   */
  this.removeFloppies = function () {
    if (self.dsks) {
      var idx = plugins.indexOf(fdc);
      if (idx !== -1) {
        plugins.splice(idx, 1);
      }
      if (typeof fdc !== 'undefined' && fdc && fdc.shutdown) {
        fdc.shutdown();
      }
      self.dsks = false;
    }
  };

  /**
   * Enable floppy disk drive support
   * Adds FDC (Floppy Disk Controller) to the system
   * For BK-0010, patches monitor ROM to jump to disk driver
   */
  this.addFloppies = function() {
    if (!self.dsks) {
      // First time: add FDC plugin and enable disks
      plugins.push(fdc);
      self.dsks = true;
    } else {
      // Already enabled: just mount/remount disks
      fdc.mountDisks();
    }
    
    // BK-0010 specific: patch monitor ROM to call disk driver
    // Writes "JMP @#160000" instruction at @120000
    if (!is11M && !self.remap) {
      self.writeWord(DISK_PATCH_ADDR1, JMP_OPCODE);      // JMP opcode
      self.writeWord(DISK_PATCH_ADDR2, DISK_DRIVER_ADDR); // Target address
    }
  };
  
  // =====================================================
  // Public Methods - Input Devices (Keyboard, Joystick)
  // =====================================================
  
  /**
   * Simulate key press on BK keyboard
   * @param {number} key - BK key code
   */
  this.keyboard_punch = function(key) {
    keyboard.punch(key);
  };
  
  /**
   * Set keyboard key down state
   * @param {boolean} isDown - True if key is pressed
   */
  this.keyboard_setKeyDown = function(isDown) {
    keyboard.setKeyDown(isDown);
  };
  
  /**
   * Set keyboard clearOnRead state (auto-release on CPU read)
   * @param {boolean} enable
   */
  this.keyboard_setClearOnRead = function(enable) {
    if (keyboard && keyboard.setClearOnRead) {
      keyboard.setClearOnRead(enable);
    }
  };

  
  /**
   * Set joystick state
   * @param {number} state - Joystick state bits
   */
  this.joystick_setState = function(state) {
    joystick.setState(state);
  };
  
  // =====================================================
  // Public Methods - Sound System Control
  // =====================================================
  
  var SYNTH_PAUSE_VALUE = 3333;  // Pause value for AY-8910
  
  this.srend = srend;

  /**
   * Update sound renderer state
   * Synchronizes with global soundOn variable from UI
   */
  this.sound_push = function() {
    // Check if sound state changed in UI
    if (srend.On !== (soundOn === 1)) {
      srend.setSound(soundOn);
    }
  };
  
  /**
   * Clear sound buffer and adjust speed
   */
  this.soundClear = function() {
    srend.clear(1);
    srend.adjConstSpeed();
  };
  
  /**
   * Configure sound system components
   * 
   * @param {boolean} synthOn - Enable AY-8910 synthesizer
   * @param {boolean} synthMix - Mix AY-8910 with speaker
   * @param {boolean} synthPaused - Pause AY-8910 initially
   * @param {boolean} covoxOn - Enable Covox DAC
   */
  this.sounds = function(synthOn, synthMix, synthPaused, covoxOn, turboSoundOn) {
    // Enable sound if any device is active
    if (synthOn || covoxOn) {
      soundOn = 1;
      self.sound_push();
    }
    
    // Configure AY-8910 / TurboSound synthesizer
    synth.On = synthOn;
    synth.mixed = synthMix;
    if (synth.enableTurboSound && turboSoundOn !== undefined) {
      synth.enableTurboSound(turboSoundOn);
    }
    
    // Set initial pause state
    if (synthPaused) {
      srend.initpause = SYNTH_PAUSE_VALUE;
    } else if (!soundOn || !synthOn || covoxOn) {
      srend.initpause = 0;
    }
    
    // Configure Covox DAC
    self.setCovoxMode(covoxOn ? COVOX_DIRECT : COVOX_OFF);
  };
  
  /**
   * Allow or prevent sound buffer clearing
   * @param {boolean} allow - True to allow clearing
   */
  this.sound_clear_allow = function(allow) {
    srend.allowClear = allow;
  };
  
  /**
   * Set output volume (0 = mute, 1 = full).
   * @param {number} vol - Volume in range 0..1
   */
  this.setVolume = function(vol) {
    srend.setVolume(vol);
  };
  
  /**
   * Get current volume (0..1).
   * @returns {number}
   */
  this.getVolume = function() {
    return srend.getVolume();
  };
  
  /**
   * Get detected sound hardware type
   * @returns {number} Sound hardware flags (0=none, 1=speaker, 2=AY8910/Covox)
   */
  this.getSoundGuess = function() {
    return synth_guess;
  };

  /**
   * Get reference to synthesizer (TurboSound / AY8910)
   * @returns {Object}
   */
  this.getSynth = function() {
    return synth;
  };

  this.timer = timer;
  this.keyboard = keyboard;

  this.getScrollReg = function() {
    return scrollReg & 0xFFFF;
  };

  this.getIOWriteReg = function() {
    return iowritereg & 0xFFFF;
  };

  this.getIOReadReg = function() {
    return (ioreadreg | joystick.getIO()) & 0xFFFF >>> 0;
  };

  this.getSysWriteReg = function() {
    return syswritereg & 0xFFFF;
  };

  this.getSysReadReg = function() {
    var tape = SYSREG_TAPE_BIT;
    var keyBit = keyboard.getKeyDown() ? 0 : SYSREG_KEY_BIT;
    var modelBits = is11M ? SYSREG_BK11M_BITS : SYSREG_BK10_BITS;
    return (tape | keyBit | modelBits) & 0xFFFF;
  };

  /**
   * Получить список системных регистров для отображения в левой панели отладчика
   * Соответствует документации bk0010-01-docs/06-системные-регистры.md
   * @returns {Array<{addr:number,name:string,write:number,read:number}>}
   */
  this.getSystemRegisters = function() {
    return [
      {
        addr: 0o176650,
        name: 'Блок ИРПС',
        write: write176650 & 0xFFFF,
        read: 0
      },
      {
        addr: 0o177660,
        name: 'Состояние клавиатуры',
        write: (keyboard && keyboard.getLastWriteStatus) ? keyboard.getLastWriteStatus() : ((keyboard && keyboard.getStatus) ? (keyboard.getStatus() & 0x40) : 0o100),
        read: (keyboard && keyboard.getStatus) ? keyboard.getStatus() : 0o100
      },
      {
        addr: 0o177662,
        name: 'Данные клавиатуры',
        write: 0,
        read: (keyboard && keyboard.getKeycode) ? keyboard.getKeycode() : 0
      },
      {
        addr: 0o177664,
        name: 'Скроллинг',
        write: scrollReg & 0xFFFF,
        read: scrollReg & 0xFFFF
      },
      {
        addr: 0o177706,
        name: 'Таймер: начальное значение',
        write: (timer && timer.getStart) ? timer.getStart() : 0,
        read: (timer && timer.getStart) ? timer.getStart() : 0
      },
      {
        addr: 0o177710,
        name: 'Таймер: счётчик',
        write: 0,
        read: (timer && timer.getCount) ? timer.getCount() : 0
      },
      {
        addr: 0o177712,
        name: 'Таймер: управление',
        write: (timer && timer.getLastWritten) ? timer.getLastWritten() : ((timer && timer.getConfig) ? (timer.getConfig() & 0xFF) : 0),
        read: (timer && timer.getConfig) ? timer.getConfig() : 0o177400
      },
      {
        addr: 0o177714,
        name: 'Порт УВВ',
        write: iowritereg & 0xFFFF,
        read: self.getIOReadReg()
      },
      {
        addr: 0o177716,
        name: 'Внешние устройства',
        write: syswritereg & 0xFFFF,
        read: self.getSysReadReg()
      }
    ];
  };

  /**
   * Прямая программная загрузка BIN файла в память (без магнитофонной задержки)
   * @param {Uint8Array|number[]} bytes - Байты бинарного файла (включая заголовок БК)
   * @param {number} [startAddress] - Начальный адрес запуска (если не указан, берется адрес загрузки)
   * @param {boolean} [autoRun=true] - Автоматически установить PC и запустить исполнение
   * @returns {{loaded:boolean,address:number,length:number,startPC:number,autoRun:boolean}}
   */
  this.directLoadBIN = function(bytes, startAddress, autoRun) {
    if (!bytes || bytes.length < 4) {
      throw new Error('Некорректный BIN файл: размер должен быть не менее 4 байт');
    }
    var d = (bytes instanceof Uint8Array) ? bytes : new Uint8Array(bytes);
    var loadAddr = (d[0] | (d[1] << 8)) & 0xFFFF;
    var len = (d[2] | (d[3] << 8)) & 0xFFFF;

    // Запись тела программы в память
    for (var i = 0; i < len && (4 + i) < d.length; i++) {
      self.writeByte(loadAddr + i, d[4 + i]);
    }

    var runAddr = (typeof startAddress === 'number' && isFinite(startAddress))
      ? (startAddress & 0xFFFF)
      : loadAddr;

    var shouldRun = (autoRun !== undefined) ? !!autoRun : true;

    if (typeof cpu !== 'undefined' && cpu && cpu.regs) {
      if (shouldRun) {
        if (!cpu.regs[6] || cpu.regs[6] === 0) {
          cpu.regs[6] = 0o1000;
        }
        if (typeof cpu.setPSW === 'function') {
          cpu.setPSW(0);
        }
        if (self.isAZBK && loadAddr >= 0o1000) {
          // Инициализируем слово статуса вектора 100 (PSW = 0), чтобы прерывания таймера
          // не вызывали случайный T-bit trace trap при запуске демонстраций, рассчитывающих на чистый PSW
          self.writeWord(0o102, 0);
        }
        cpu.regs[7] = runAddr;
        if (typeof dbg !== 'undefined' && dbg) {
          dbg.active = false;
        }
      }
    }

    return {
      loaded: true,
      address: loadAddr,
      length: len,
      startPC: runAddr,
      autoRun: shouldRun
    };
  };

  /**
   * Настройка платформы и конфигурации БК программно
   * @param {string} mode - Имя режима: 'B10'|'F10'|'B11'|'base10'|'FDD10'|'FDD11'|'SMK10'|'SMK11'|'AZ10'|'AZ11'
   * @returns {string} Текущий установленный режим
   */
  this.configurePlatform = function(mode) {
    switch (mode) {
      case 'B10':
      case 'BK0010':
      case 'БК0010':
        self.setBASIC10Model();
        break;
      case 'F10':
      case 'FOCAL10':
        self.setFOCAL10Model();
        break;
      case 'B26':
      case 'BASIC26':
        self.setBASIC26Model();
        break;
      case 'B11':
      case 'BK0011M':
      case 'BK11M':
      case 'БК0011М':
        self.setBASIC11Model();
        break;
      case 'base10':
        self.setBase10Model();
        break;
      case 'FDD10':
        self.setFDD10Model();
        break;
      case 'FDD11':
        self.setFDD11Model();
        break;
      case 'SMK10':
        self.setSMK512Model(false);
        break;
      case 'SMK11':
        self.setSMK512Model(true);
        break;
      case 'AZ10':
      case 'AZBK10':
      case 'AZБК10':
        self.setAZBKModel(false);
        break;
      case 'AZ11':
      case 'AZBK11':
      case 'AZБК11':
      case 'AZBK':
      case 'AZБК':
        self.setAZBKModel(true);
        break;
      default:
        throw new Error('Неизвестный режим платформы: ' + mode);
    }
    return mode;
  };

  // =====================================================
  // Constructor Initialization
  // =====================================================
  
  // Initialize palette maps and plugins
  init();
  
  // Load all ROM images into memory
  memLoads0();
  
  // Configure initial sound settings
  self.setCovoxMode(COVOX_OFF);  // Covox off by default (can sound like drill in WebAudio)
  
  // Set default BK model to BK-0010 with BASIC
  self.setBASIC10Model();
  
  // Connect AY-8910 synthesizer to sound renderer
  srend.setSynth(synth);
  srend.menstr = menstr;

  /**
   * Включить/выключить девайс «Менестрель» (выбор звуковой карты UI)
   * @param {boolean} on - девайс активен
   */
  this.setMenstrEnabled = function(on) {
    menstrEnabled = !!on;
    srend.menstrEnabled = !!on;
  };

  /**
   * Переключатель «5»/«6» на корпусе БМС: режим «5» — 5 голосов + таймер ПРТ
   * @param {boolean} on - true = режим «5»
   */
  this.setMenstrMode5 = function(on) {
    menstr.setMode5(!!on);
  };

  // =====================================================
  // Save/Load State Functions (for save state feature)
  // =====================================================

  /**
   * Get complete system state (memory dump + configuration)
   * Used for save state functionality
   */
  this.getState = function() {
    return {
      version: 2,
      memory: memory.slice(),
      config: {
        is11M: is11M,
        dsks: self.dsks,
        remap: self.remap,
        rom160length: rom160length,
        videoMode: videoMode,
        paletteReg: paletteReg,
        scrollReg: scrollReg,
        syswritereg: syswritereg,
        iowritereg: iowritereg,
        ioreadreg: ioreadreg,
        covoxEnabled: covoxEnabled,
        covoxSmart: covoxSmart,
        covoxByte: covoxByte,
        synth_guess: synth_guess,
        menstrEnabled: menstrEnabled,
        mmap: mmap.slice(),
        mmap_readable: mmap_readable.slice(),
        mmap_writeable: mmap_writeable.slice(),
        fakeTape: {
          prep: self.FakeTape.prep,
          filename: self.FakeTape.filename,
          bytes: self.FakeTape.bytes.slice ? self.FakeTape.bytes.slice() : [],
          tapeIndex: self.FakeTape.tapeIndex || 0,
          archiveFiles: self.FakeTape.archiveFiles || {},
          archiveList: self.FakeTape.archiveList || []
        }
      },
      devices: {
        keyboard: keyboard.getState(),
        timer: timer.getState(),
        sound: srend.getState(),
        synth: synth.getState(),
        menstr: menstr.getState()
      }
    };
  };

  /**
   * Restore complete system state (memory dump + configuration)
   * Used for load state functionality
   */
  this.setState = function(stateData) {
    if (!stateData) {
      console.warn("Invalid state data for restore");
      return;
    }
    
    var i;
    
    // Restore memory (полный дамп — без перезагрузки ROM)
    if (stateData.memory && stateData.memory.length === MEMORY_SIZE) {
      for (var i = 0; i < MEMORY_SIZE; i++) {
        memory[i] = stateData.memory[i];
      }
    }
    
    // Restore configuration
    if (stateData.config) {
      var cfg = stateData.config;
      
      is11M = cfg.is11M || false;
      self.dsks = cfg.dsks || false;
      self.remap = cfg.remap || false;
      rom160length = (cfg.rom160length !== undefined) ? cfg.rom160length : rom160length;
      videoMode = (cfg.videoMode !== undefined) ? cfg.videoMode : VIDEO_MODE_BW;
      paletteReg = (cfg.paletteReg !== undefined) ? cfg.paletteReg : 0;
      scrollReg = (cfg.scrollReg !== undefined) ? cfg.scrollReg : 0;
      syswritereg = (cfg.syswritereg !== undefined) ? cfg.syswritereg : 0;
      iowritereg = (cfg.iowritereg !== undefined) ? cfg.iowritereg : 0;
      ioreadreg = (cfg.ioreadreg !== undefined) ? cfg.ioreadreg : 0;
      covoxEnabled = !!cfg.covoxEnabled;
      covoxSmart = !!cfg.covoxSmart;
      covoxByte = !!cfg.covoxByte;
      synth_guess = (cfg.synth_guess !== undefined) ? cfg.synth_guess : SOUND_NONE;
      menstrEnabled = !!cfg.menstrEnabled;
      
      // Восстановить таблицу отображения памяти (без memLoads0!)
      if (cfg.mmap && cfg.mmap.length === MEMORY_MAP_PAGES) {
        for (i = 0; i < MEMORY_MAP_PAGES; i++) {
          mmap[i] = cfg.mmap[i];
          mmap_readable[i] = cfg.mmap_readable ? cfg.mmap_readable[i] : true;
          mmap_writeable[i] = cfg.mmap_writeable ? cfg.mmap_writeable[i] : false;
        }
      }
      
      srend.covox = covoxEnabled;
      
      if (cfg.fakeTape) {
        self.FakeTape.prep = cfg.fakeTape.prep || false;
        self.FakeTape.filename = cfg.fakeTape.filename || "";
        self.FakeTape.bytes = cfg.fakeTape.bytes || [];
        self.FakeTape.tapeIndex = cfg.fakeTape.tapeIndex || 0;
        self.FakeTape.archiveFiles = cfg.fakeTape.archiveFiles || {};
        self.FakeTape.archiveList = cfg.fakeTape.archiveList || [];
      }
    }
    
    // Restore device states (keyboard, timer, sound)
    if (stateData.devices) {
      if (stateData.devices.keyboard) {
        keyboard.setState(stateData.devices.keyboard);
      }
      if (stateData.devices.timer) {
        timer.setState(stateData.devices.timer);
      }
      if (stateData.devices.synth) {
        synth.setState(stateData.devices.synth);
      }
      if (stateData.devices.menstr) {
        menstr.setState(stateData.devices.menstr);
      }
      if (stateData.devices.sound) {
        srend.setState(stateData.devices.sound);
      }
    }
    
    // Перерисовать экран из восстановленной видеопамяти
    scrdefs();
    
    console.log("System state restored");
  };

  /**
   * Синхронизировать счётчики циклов устройств после восстановления CPU
   * @param {number} cpuCycles - Текущее значение cpu.Cycles
   */
  this.syncCyclesAfterRestore = function(cpuCycles) {
    timer.cycles = cpuCycles;
    srend.cycles = cpuCycles;
    srend.clear(1);
  };
  
  return this;
};
