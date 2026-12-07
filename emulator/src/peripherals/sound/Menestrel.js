/**
 * Menestrel — эмуляция музыкальной приставки «Менестрель»
 *
 * Аппаратура: два таймера КР580ВИ53 (клон i8253, тактовая 1 МГц),
 * подключённые к порту периферии 0o177714 (разъём УП).
 * У каждого чипа 3 счётчика → 6 голосов; выход стерео с перекрёстом 7 %.
 *
 * Референсы:
 *  - BKEMU Android (su.comp.bk.arch.io.audio.Menestrel, port MAME pit8253.cpp) —
 *    за основу взята его fixed-point модель счётчиков;
 *  - BKemuv4 (devemu/Menestrel.cpp) — карта выводов и latch-логика nWR;
 *  - РЭ «Менестрель»: код частоты = 1000000 / частота_Гц.
 *
 * Декодирование записи в порт (все сигналы инверсные, pins = ~word):
 *   бит 15  GATE   — разрешение счёта (он же mute)
 *   бит 12  nWR    — запись (активна низкая)
 *   бит 11  nCS_R  — выбор чипа ПРАВОГО канала (активен низкий)
 *   бит 10  nCS_L  — выбор чипа ЛЕВОГО канала (активен низкий)
 *   биты 9:8  A1:A0 — номер счётчика (0–2) или 3 = регистр управления
 *   биты 7:0  DATA — данные / байт управляющего слова
 * Уровни пинов запоминаются, пока nWR низкий, и применяются по фронту nWR.
 *
 * Ограничения (осознанные): BCD-режим счётчиков не поддерживается
 * (БММ его не использует); режим таймера «5» (ПРТ-прерывания) не эмулируется.
 *
 * (c) 2026 - by Ivan "VDM" Kalininskiy <https://t.me/VanDamM>
 */
Menestrel = function()
{
  var self = this;

  // Тактовая частота КР580ВИ53, Гц
  var TIMER_CLOCK = 1000000;

  // Fixed-point масштаб: один аудиосэмпл = STEP единиц
  var STEP = 0x8000;

  // Проценты перекрёстного проникновения канала в противоположный
  var CROSSTALK_PERCENT = 7;

  // Масштаб выхода: конвенция SoundRenderer — сэмплы в диапазоне ±32
  // (как у azbkSound), masterScale = volume/32 нормализует их в [-1, 1].
  // Выход чипа = среднее трёх счётчиков [0, 1]; при всех трёх высокий = 32.
  var AMPLITUDE = 32;

  // Биты выводов порта 0o177714
  var PIN_GATE  = 0x8000; // бит 15
  var PIN_WRITE = 0x1000; // бит 12, nWR
  var PIN_CS_R  = 0x0800; // бит 11, nCS правого чипа
  var PIN_CS_L  = 0x0400; // бит 10, nCS левого чипа

  // Фазы счётчика (как m_phase в MAME pit8253.cpp)
  var PHASE_UNLOADED = 0; // слово управления/счёт не записаны
  var PHASE_LOAD     = 1; // счёт записан, загрузка на следующем такте
  var PHASE_HIGH     = 2; // выход высокий активен / идёт счёт
  var PHASE_LOW      = 3; // выход низкий / терминальный счёт

  /**
   * Один счётчик КР580ВИ53 (fixed-point, перенос Counter53 из BKEMU Android)
   * @param {number} updateStep - единиц STEP на один аудиосэмпл
   */
  function Counter53(updateStep)
  {
    var c = this;
    c.updateStep = updateStep;
    c.ctrlWord = 0;
    c.phase = PHASE_UNLOADED;
    c.countReg = 0;
    c.valueReg = 0;
    c.outputState = 0; // до программирования выход низкий (тишина)
    c.isWaitHighByteValue = false;
    c.lowByteValue = 0;
    c.fpCount = 0;
    c.fpPeriodHi = 0;
    c.fpPeriodLo = 0;

    /** Режим чтения/записи: биты [5:4] управляющего слова */
    c.access = function() { return (c.ctrlWord >> 4) & 0x03; };

    /** Режим работы: биты [3:1]; режимы 6/7 алисятся в 2/3 */
    c.mode = function() {
      return (c.ctrlWord >> 1) & (((c.ctrlWord & 0x04) !== 0) ? 0x03 : 0x07);
    };

    /** Запись байта управления (SC-биты уже декодированы вызывающей стороной) */
    c.writeControlWord = function(data) {
      c.ctrlWord = data & 0x3F;
      c.isWaitHighByteValue = false;
      c.phase = PHASE_UNLOADED;
      // Режим 0 стартует с низкого выхода, остальные — с высокого
      c.outputState = (c.mode() !== 0) ? 1 : 0;
      c.fpCount = 0;
      c.fpPeriodHi = 0;
      c.fpPeriodLo = 0;
    };

    /** Запись одного байта счётчика в регистр данных */
    c.writeCountByte = function(data) {
      var mode = c.mode();
      var fullCount = -1;

      switch (c.access()) {
        case 1: // только мл. байт
          fullCount = data;
          break;
        case 2: // только ст. байт
          fullCount = data << 8;
          break;
        case 3: // сначала мл., затем ст. байт
          if (!c.isWaitHighByteValue) {
            c.lowByteValue = data;
            if (mode === 0) {
              // Запись мл. байта в режиме 0 прерывает текущий цикл счёта
              c.phase = PHASE_UNLOADED;
              c.outputState = 0;
            }
          } else {
            fullCount = c.lowByteValue | (data << 8);
          }
          c.isWaitHighByteValue = !c.isWaitHighByteValue;
          break;
      }

      if (fullCount >= 0) {
        c.doLoadCount(fullCount);
        if (mode === 0) {
          c.outputState = 0; // выход низкий при записи счёта
        }
      }
    };

    /** Реакция на фронт GATE */
    c.onGateRise = function() {
      if (c.phase === PHASE_UNLOADED) return;
      var mode = c.mode();
      if (mode === 1 || mode === 5) {
        // Аппаратно управляемые режимы: фронт перезапускает one-shot
        c.phase = PHASE_LOAD;
      } else if ((mode === 2 || mode === 3) && c.phase >= PHASE_HIGH) {
        // Повторяющие режимы: фронт вызывает немедленную перезагрузку
        c.phase = PHASE_LOAD;
      }
    };

    /** Сохранить новый счёт и продвинуть фазу (аналог load_count в MAME) */
    c.doLoadCount = function(newCount) {
      var mode = c.mode();

      // Особые случаи для count=1 (как в MAME)
      if (newCount === 1) {
        if (mode === 2) newCount = 2;
        else if (mode === 3) newCount = 0; // двоичный 0 означает 65536
      }

      c.countReg = newCount;

      if (mode === 2 || mode === 3) {
        // Первая запись запускает счёт; последующие — на границе перезагрузки
        if (c.phase === PHASE_UNLOADED) {
          c.phase = PHASE_LOAD;
        }
      } else if (mode === 0 || mode === 4) {
        // Программно управляемые режимы: перезапуск при каждой записи счёта
        c.phase = PHASE_LOAD;
      }
      // Режимы 1 и 5 управляются фронтом GATE
    };

    /** Сбросить счётчик к начальному (тихому) состоянию */
    c.reset = function() {
      c.ctrlWord = 0;
      c.phase = PHASE_UNLOADED;
      c.countReg = 0;
      c.valueReg = 0;
      c.outputState = 0;
      c.isWaitHighByteValue = false;
      c.lowByteValue = 0;
      c.fpCount = 0;
      c.fpPeriodHi = 0;
      c.fpPeriodLo = 0;
    };

    /** Передать CR в CE и пересчитать полупериоды */
    c.loadCounterValue = function() {
      c.valueReg = c.countReg;
      c.recomputePeriods();
    };

    /** Эффективное значение счёта: 0 трактуется как 65536 */
    c.adjustedCount = function() {
      var v = c.valueReg & 0xFFFF;
      return (v === 0) ? 0x10000 : v;
    };

    /** Пересчёт fpPeriodHi / fpPeriodLo из CE и режима */
    c.recomputePeriods = function() {
      var adj = c.adjustedCount();
      var mode = c.mode();

      switch (mode) {
        case 3: // Меандр: high = ceil(N/2), low = floor(N/2)
          c.fpPeriodHi = ((adj + 1) >> 1) * c.updateStep;
          c.fpPeriodLo = (adj >> 1) * c.updateStep;
          break;
        case 2: // Генератор частоты: high = N-1, low = 1
          c.fpPeriodHi = Math.max(1, adj - 1) * c.updateStep;
          c.fpPeriodLo = c.updateStep;
          break;
        default: // Режимы 0, 1, 4, 5: счёт N тиков, затем импульс 1 такт
          c.fpPeriodHi = adj * c.updateStep;
          c.fpPeriodLo = c.updateStep;
          break;
      }

      if (c.fpPeriodHi <= 0) c.fpPeriodHi = c.updateStep;
      if (c.fpPeriodLo <= 0) c.fpPeriodLo = c.updateStep;
    };

    /**
     * Продвинуть счётчик на один аудиосэмпл и вернуть средневзвешенный
     * уровень выхода в диапазоне [0, STEP]
     * @param {boolean} gateState - текущий уровень GATE
     */
    c.computeSample = function(gateState) {
      var mode = c.mode();

      // PHASE_LOAD: счёт записан — загрузить CE из CR и начать счёт
      if (c.phase === PHASE_LOAD) {
        c.loadCounterValue();
        c.phase = PHASE_HIGH;
        c.outputState = (mode === 0) ? 0 : 1;
        c.fpCount = c.fpPeriodHi;
      }

      // Счётчик ещё не настроен
      if (c.phase === PHASE_UNLOADED) {
        return c.outputState * STEP;
      }

      // GATE = 0 запрещает счёт в режимах 0, 2, 3, 4 (по уровню)
      if (!gateState && mode !== 1 && mode !== 5) {
        if (mode === 3) {
          c.outputState = 1; // режим 3: низкий GATE мгновенно ставит выход в 1
        }
        return c.outputState * STEP;
      }

      // Незавершённые режимы, дошедшие до конца — выход защёлкнут в высоком
      if (c.phase === PHASE_LOW && (mode === 0 || mode === 1)) {
        return STEP;
      }

      return c.advanceCounter(mode);
    };

    /**
     * Продвинуть фиксированный накопитель на STEP единиц, обрабатывая
     * несколько переходов счёта внутри одного сэмпла; вернуть уровень [0, STEP]
     */
    c.advanceCounter = function(mode) {
      var vola = 0;
      var left = STEP;

      while (left > 0) {
        var consume = Math.min(c.fpCount, left);
        if (c.outputState === 1) vola += consume;
        c.fpCount -= consume;
        left -= consume;

        if (c.fpCount <= 0) {
          switch (mode) {
            case 0: // Выход высокий на терминальном счёте и остаётся
              c.outputState = 1;
              c.phase = PHASE_LOW;
              c.fpCount = STEP;
              left = 0;
              break;

            case 1: // One-shot завершён; выход высокий до повторного запуска
              c.outputState = 1;
              c.phase = PHASE_LOW;
              c.fpCount = STEP;
              left = 0;
              break;

            case 2: // Генератор частоты: низкий импульс, затем перезагрузка
              if (c.phase === PHASE_HIGH) {
                c.outputState = 0;
                c.phase = PHASE_LOW;
                c.fpCount += c.fpPeriodLo;
              } else {
                c.loadCounterValue(); // подхватывает свежезаписанный счёт
                c.outputState = 1;
                c.phase = PHASE_HIGH;
                c.fpCount += c.fpPeriodHi;
              }
              break;

            case 3: // Меандр: перезагрузка на каждой границе полупериода
              if (c.phase === PHASE_HIGH) {
                c.loadCounterValue();
                c.outputState = 0;
                c.phase = PHASE_LOW;
                c.fpCount += c.fpPeriodLo;
              } else {
                c.loadCounterValue();
                c.outputState = 1;
                c.phase = PHASE_HIGH;
                c.fpCount += c.fpPeriodHi;
              }
              break;

            case 4: // Программный строб: N тиков высокий, 1 такт низкий, стоп
              if (c.phase === PHASE_HIGH) {
                c.outputState = 0;
                c.phase = PHASE_LOW;
                c.fpCount += c.fpPeriodLo;
              } else {
                c.outputState = 1;
                c.phase = PHASE_UNLOADED; // нужен программный перезапуск
                c.fpCount = STEP;
                left = 0;
              }
              break;

            case 5: // Аппаратный строб: то же, но перезапуск по фронту GATE
              if (c.phase === PHASE_HIGH) {
                c.outputState = 0;
                c.phase = PHASE_LOW;
                c.fpCount += c.fpPeriodLo;
              } else {
                c.outputState = 1;
                c.phase = PHASE_UNLOADED; // нужен фронт GATE
                c.fpCount = STEP;
                left = 0;
              }
              break;
          }

          // Защита от бесконечного цикла при схлопнувшемся периоде
          if (c.fpCount <= 0 && left > 0) {
            c.fpCount = c.updateStep;
            break;
          }
        }
      }

      return vola;
    };

    /** Сохранить состояние счётчика (для save state) */
    c.getState = function() {
      return {
        cw: c.ctrlWord, ph: c.phase, cr: c.countReg, ce: c.valueReg,
        os: c.outputState, wm: c.isWaitHighByteValue, lb: c.lowByteValue,
        fc: c.fpCount
      };
    };

    /** Восстановить состояние счётчика (fpPeriodHi/Lo пересчитываются) */
    c.setState = function(s, newUpdateStep) {
      c.updateStep = newUpdateStep;
      c.ctrlWord = s.cw | 0;
      c.phase = s.ph | 0;
      c.countReg = s.cr | 0;
      c.valueReg = s.ce | 0;
      c.outputState = s.os | 0;
      c.isWaitHighByteValue = !!s.wm;
      c.lowByteValue = s.lb | 0;
      c.fpCount = s.fc | 0;
      c.recomputePeriods();
    };
  }

  /**
   * Один КР580ВИ53: три счётчика с общим GATE
   * @param {number} updateStep - единиц STEP на один аудиосэмпл
   */
  function Timer53(updateStep)
  {
    var t = this;
    t.counters = [new Counter53(updateStep), new Counter53(updateStep), new Counter53(updateStep)];
    t.gateState = false; // до первой записи GATE = 0 (тишина, как на железе)

    /** Сбросить чип */
    t.reset = function() {
      t.gateState = false;
      for (var i = 0; i < 3; i++) {
        t.counters[i].reset();
      }
    };

    /**
     * Запись байта в чип
     * @param {number} reg - адрес i8253 (0–2 = данные счётчика, 3 = управление)
     * @param {number} data - байт
     */
    t.write = function(reg, data) {
      if (reg === 3) {
        // Регистр управления: декодировать выбор счётчика
        var counterIdx = (data >> 6) & 0x03;
        if (counterIdx === 3) return; // команда read-back — не нужна для звука
        var access = (data >> 4) & 0x03;
        if (access === 0) return;     // команда защёлки счёта — не нужна для звука
        t.counters[counterIdx].writeControlWord(data);
      } else {
        t.counters[reg].writeCountByte(data);
      }
    };

    /** Обновить уровень GATE; фронт уведомляет счётчики */
    t.setGate = function(newGateState) {
      var risingEdge = newGateState && !t.gateState;
      t.gateState = newGateState;
      if (risingEdge) {
        for (var i = 0; i < 3; i++) {
          t.counters[i].onGateRise();
        }
      }
    };

    /** Вычислить один сэмпл канала: среднее трёх счётчиков, [0, STEP] */
    t.computeOutput = function() {
      var total = 0;
      for (var i = 0; i < 3; i++) {
        total += t.counters[i].computeSample(t.gateState);
      }
      return total / 3;
    };

    /**
     * Режим «5»: в звук идут счётчики 0 и 1 (среднее двух), а выход счётчика 2
     * (OUT2) снимается отдельно — он идёт на вход ПРТ
     * @returns {{sound: number, out2: number}} уровень канала [0, STEP] и OUT2
     */
    t.computeOutputM5 = function() {
      var total = 0;
      for (var i = 0; i < 2; i++) {
        total += t.counters[i].computeSample(t.gateState);
      }
      var out2 = t.counters[2].computeSample(t.gateState);
      return { sound: total / 2, out2: out2 };
    };

    /** Сохранить состояние чипа */
    t.getState = function() {
      var out = { g: t.gateState, c: [] };
      for (var i = 0; i < 3; i++) {
        out.c.push(t.counters[i].getState());
      }
      return out;
    };

    /** Восстановить состояние чипа */
    t.setState = function(s, newUpdateStep) {
      t.gateState = !!s.g;
      for (var i = 0; i < 3; i++) {
        t.counters[i].setState(s.c[i], newUpdateStep);
      }
    };
  }

  // ============================================================================
  // Состояние девайса
  // ============================================================================

  var leftTimer = null;
  var rightTimer = null;

  var lastGatePinState = false;
  var lastWritePinState = true;
  var lastPinStates = 0xFFFF;

  var sampleRate = 48000;

  // Режим «5»: OUT2 правого таймера идёт на вход ПРТ (прерывание по вектору
  // 0o100), в звук идут только счётчики 0 и 1 правого чипа (всего 5 голосов).
  // Режим «6» (по умолчанию): все 6 голосов, ПРТ не используется.
  var mode5 = false;

  // Ожидающее прерывание ПРТ (фронт OUT2 правого таймера) и предыдущий уровень
  var prtPending = false;
  var prevOut2 = 0;

  // Состояние ФНЧ (DC-блокер) выходов: убрает постоянную составляющую
  // меандра и щелчки при включении/выключении звука
  var dcInL = 0, dcOutL = 0, dcInR = 0, dcOutR = 0;

  /** Один такт однополюсного ФНЧ: out = x - dcIn + 0.995 * dcOut */
  function dcBlock(x, dcIn, dcOut) {
    var out = x - dcIn + 0.995 * dcOut;
    if (Math.abs(out) < 0.01) out = 0;
    return { in: x, out: out };
  }

  /** Единиц STEP на один аудиосэмпл: STEP * sampleRate / 1 МГц */
  function computeUpdateStep()
  {
    return Math.max(1, Math.floor(STEP * sampleRate / TIMER_CLOCK));
  }

  function createTimers()
  {
    var updateStep = computeUpdateStep();
    leftTimer = new Timer53(updateStep);
    rightTimer = new Timer53(updateStep);
  }

  // ============================================================================
  // Публичный API
  // ============================================================================

  /**
   * Установка частоты дискретизации (пересчёт updateStep)
   * @param {number} sr - частота дискретизации, Гц
   */
  self.setSampleRate = function(sr)
  {
    if (!sr || sr <= 0) return;
    sampleRate = sr;
    if (leftTimer && rightTimer) {
      createTimers(); // дёшево: состояние девайса пересоздаётся только при смене частоты
      // пересоздание обнулит счётчики — восстановим состояние ниже при необходимости
    }
  };

  /** Сброс девайса (после cpu.reset()); режим «5»/«6» сохраняется */
  self.reset = function()
  {
    createTimers();
    lastGatePinState = false;
    lastWritePinState = true;
    lastPinStates = 0xFFFF;
    prtPending = false;
    prevOut2 = 0;
  };

  /**
   * Переключение режима переключателя «5»/«6» на корпусе БМС
   * @param {boolean} on - true = режим «5» (таймер + 5 голосов)
   */
  self.setMode5 = function(on)
  {
    mode5 = !!on;
    prtPending = false;
    prevOut2 = 0;
  };

  /** Есть ли ожидающее прерывание ПРТ (взгляд без сброса) */
  self.prtPendingFlag = function()
  {
    return prtPending;
  };

  /** Сбросить ожидающее прерывание ПРТ */
  self.consumePrt = function()
  {
    prtPending = false;
  };

  /**
   * Запись слова в порт 0o177714 (декодирование выводов приставки).
   * Вызывается из BKSystem при каждой записи в PORT_IO_STATUS —
   * и при записи слова, и при байтовых записях (latch по nWR отсекает дубли).
   * @param {number} word - 16-битное слово шины БЕЗ инверсии
   */
  self.writePort = function(word)
  {
    var pins = (~word) & 0xFFFF;

    var writePinState = (pins & PIN_WRITE) !== 0;
    var gatePinState = (pins & PIN_GATE) !== 0;
    var gateChanged = (lastGatePinState !== gatePinState);

    if (!writePinState) {
      // Пока nWR низкий — запоминаем состояния пинов
      lastPinStates = pins;
    } else if (!lastWritePinState) {
      // По фронту nWR применяем защёлкнутые состояния
      var selLeft = (lastPinStates & PIN_CS_L) === 0;
      var selRight = (lastPinStates & PIN_CS_R) === 0;
      if (selLeft || selRight) {
        var reg = (lastPinStates >> 8) & 0x03;
        var value = lastPinStates & 0xFF;
        if (selLeft) leftTimer.write(reg, value);
        if (selRight) rightTimer.write(reg, value);
      }
    }

    if (gateChanged) {
      leftTimer.setGate(gatePinState);
      rightTimer.setGate(gatePinState);
    }

    lastWritePinState = writePinState;
    lastGatePinState = gatePinState;
  };

  /**
   * Сгенерировать следующий аудиосэмпл с учётом перекрёста каналов
   * @returns {number[]} [left, right] в диапазоне [-1, 1]
   */
  self.nextSample = function()
  {
    var l = leftTimer.computeOutput() / STEP * AMPLITUDE;
    var r;

    if (mode5) {
      // Режим «5»: правый канал — два счётчика; OUT2 правого таймера — ПРТ
      var m5 = rightTimer.computeOutputM5();
      r = m5.sound / STEP * AMPLITUDE;
      if (prevOut2 < STEP / 2 && m5.out2 >= STEP / 2) {
        prtPending = true;  // фронт OUT2 -> импульс ПРТ
      }
      prevOut2 = m5.out2;
    } else {
      r = rightTimer.computeOutput() / STEP * AMPLITUDE;
    }

    // Перекрёст: доля каждого канала попадает в противоположный
    var ct = CROSSTALK_PERCENT / 100;
    var mixedL = l * (1 - ct) + r * ct;
    var mixedR = r * (1 - ct) + l * ct;

    // DC-блокер: меандр однополярен (0..AMPLITUDE), постоянная составляющая
    // в микшер не годится
    var fL = dcBlock(mixedL, dcInL, dcOutL);
    dcInL = fL.in; dcOutL = fL.out;
    var fR = dcBlock(mixedR, dcInR, dcOutR);
    dcInR = fR.in; dcOutR = fR.out;

    return [fL.out, fR.out];
  };

  /** Сохранить состояние девайса (секция save state) */
  self.getState = function()
  {
    return {
      sr: sampleRate,
      m5: mode5,
      l: leftTimer.getState(),
      r: rightTimer.getState(),
      d: [dcInL, dcOutL, dcInR, dcOutR]
    };
  };

  /** Восстановить состояние девайса */
  self.setState = function(s)
  {
    if (!s) return;
    createTimers();
    leftTimer.setState(s.l, computeUpdateStep());
    rightTimer.setState(s.r, computeUpdateStep());
    lastGatePinState = s.l.g;
    lastWritePinState = true;
    lastPinStates = 0xFFFF;
    if (s.d) {
      dcInL = s.d[0]; dcOutL = s.d[1]; dcInR = s.d[2]; dcOutR = s.d[3];
    } else {
      dcInL = dcOutL = dcInR = dcOutR = 0;
    }
    if (s.m5 !== undefined) {
      mode5 = !!s.m5;
    }
    prtPending = false;
    prevOut2 = 0;
  };

  // Пересоздать таймеры с частотой по умолчанию
  createTimers();
};