#include "audio_recorder.h"

#include <Wire.h>
#include <math.h>
#include <string.h>
#include "board_pins.h"

namespace {

constexpr size_t I2S_READ_CHUNK_BYTES = 2048;
constexpr size_t PROBE_READ_BYTES = 1024;
constexpr size_t I2S_TX_CHUNK_SAMPLES = 256;
constexpr uint8_t BEEP_DAC_VOL = 0xB4;
constexpr int16_t BEEP_PEAK_AMP = 14000;
constexpr uint16_t BEEP_FADE_MS = 8;
constexpr float TWO_PI_F = 6.28318530718f;

inline void writeLe16(uint8_t* dst, uint16_t v) {
  dst[0] = static_cast<uint8_t>(v & 0xFF);
  dst[1] = static_cast<uint8_t>((v >> 8) & 0xFF);
}

inline void writeLe32(uint8_t* dst, uint32_t v) {
  dst[0] = static_cast<uint8_t>(v & 0xFF);
  dst[1] = static_cast<uint8_t>((v >> 8) & 0xFF);
  dst[2] = static_cast<uint8_t>((v >> 16) & 0xFF);
  dst[3] = static_cast<uint8_t>((v >> 24) & 0xFF);
}

void computePcmStats(const uint8_t* pcm, size_t bytes, int16_t& outPeak, uint16_t& outRms) {
  size_t sampleCount = bytes / sizeof(int16_t);
  if (sampleCount == 0) {
    outPeak = 0;
    outRms = 0;
    return;
  }

  const auto* samples = reinterpret_cast<const int16_t*>(pcm);
  int32_t peak = 0;
  uint64_t sumSq = 0;

  for (size_t i = 0; i < sampleCount; i++) {
    int32_t s = samples[i];
    int32_t absVal = (s < 0) ? -s : s;
    if (absVal > peak) {
      peak = absVal;
    }
    sumSq += static_cast<uint64_t>(static_cast<int64_t>(s) * static_cast<int64_t>(s));
  }

  outPeak = static_cast<int16_t>(peak > 32767 ? 32767 : peak);
  outRms = static_cast<uint16_t>(sqrt(static_cast<double>(sumSq) / static_cast<double>(sampleCount)));
}

} // namespace

bool AudioRecorder::writeReg(uint8_t reg, uint8_t val) {
  Wire.beginTransmission(ES8311_I2C_ADDR);
  Wire.write(reg);
  Wire.write(val);
  return Wire.endTransmission() == 0;
}

bool AudioRecorder::readReg(uint8_t reg, uint8_t& val) {
  Wire.beginTransmission(ES8311_I2C_ADDR);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) {
    return false;
  }
  if (Wire.requestFrom(ES8311_I2C_ADDR, static_cast<uint8_t>(1)) != 1) {
    return false;
  }
  val = static_cast<uint8_t>(Wire.read());
  return true;
}

bool AudioRecorder::initI2sFullDuplex() {
  if (txHandle_ != nullptr && rxHandle_ != nullptr) {
    return true;
  }

  i2s_chan_config_t chanCfg = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
  chanCfg.auto_clear = true;
  chanCfg.dma_desc_num = 8;
  chanCfg.dma_frame_num = 512;

  esp_err_t err = i2s_new_channel(&chanCfg, &txHandle_, &rxHandle_);
  if (err != ESP_OK || txHandle_ == nullptr || rxHandle_ == nullptr) {
    Serial.printf("[Audio] i2s_new_channel full-duplex failed: %d\n", static_cast<int>(err));
    if (txHandle_ != nullptr) {
      i2s_del_channel(txHandle_);
      txHandle_ = nullptr;
    }
    if (rxHandle_ != nullptr) {
      i2s_del_channel(rxHandle_);
      rxHandle_ = nullptr;
    }
    return false;
  }

  i2s_std_config_t rxCfg = {};
  rxCfg.clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(foxie_audio::SAMPLE_RATE);
  rxCfg.clk_cfg.mclk_multiple = I2S_MCLK_MULTIPLE_256;

  rxCfg.slot_cfg =
    I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO);
  rxCfg.slot_cfg.slot_mask = I2S_STD_SLOT_LEFT;

  rxCfg.gpio_cfg.mclk = static_cast<gpio_num_t>(PIN_I2S_MCLK);
  rxCfg.gpio_cfg.bclk = static_cast<gpio_num_t>(PIN_I2S_BCLK);
  rxCfg.gpio_cfg.ws = static_cast<gpio_num_t>(PIN_I2S_WS);
  rxCfg.gpio_cfg.dout = static_cast<gpio_num_t>(PIN_I2S_DOUT);
  rxCfg.gpio_cfg.din = static_cast<gpio_num_t>(PIN_I2S_DIN);
  rxCfg.gpio_cfg.invert_flags.mclk_inv = false;
  rxCfg.gpio_cfg.invert_flags.bclk_inv = false;
  rxCfg.gpio_cfg.invert_flags.ws_inv = false;

  err = i2s_channel_init_std_mode(rxHandle_, &rxCfg);
  if (err != ESP_OK) {
    Serial.printf("[Audio] i2s_channel_init_std_mode(RX) failed: %d\n", static_cast<int>(err));
    i2s_del_channel(txHandle_);
    i2s_del_channel(rxHandle_);
    txHandle_ = nullptr;
    rxHandle_ = nullptr;
    return false;
  }

  i2s_std_config_t txCfg = rxCfg;
  txCfg.slot_cfg.slot_mask = I2S_STD_SLOT_BOTH;

  err = i2s_channel_init_std_mode(txHandle_, &txCfg);
  if (err != ESP_OK) {
    Serial.printf("[Audio] i2s_channel_init_std_mode(TX) failed: %d\n", static_cast<int>(err));
    i2s_del_channel(txHandle_);
    i2s_del_channel(rxHandle_);
    txHandle_ = nullptr;
    rxHandle_ = nullptr;
    return false;
  }

  i2sEnabled_ = false;
  return true;
}

bool AudioRecorder::enableI2s() {
  if (i2sEnabled_) {
    return true;
  }
  if (txHandle_ == nullptr || rxHandle_ == nullptr) {
    return false;
  }

  // In full-duplex mode on ESP32-S3, both TX and RX must be enabled together so BCLK/WS tick cleanly
  esp_err_t txErr = i2s_channel_enable(txHandle_);
  if (txErr != ESP_OK) {
    Serial.printf("[Audio] i2s_channel_enable(TX) failed: %d\n", static_cast<int>(txErr));
    return false;
  }
  esp_err_t rxErr = i2s_channel_enable(rxHandle_);
  if (rxErr != ESP_OK) {
    Serial.printf("[Audio] i2s_channel_enable(RX) failed: %d\n", static_cast<int>(rxErr));
    i2s_channel_disable(txHandle_);
    return false;
  }

  i2sEnabled_ = true;
  return true;
}

void AudioRecorder::disableI2s() {
  if (!i2sEnabled_) {
    return;
  }
  if (rxHandle_ != nullptr) {
    i2s_channel_disable(rxHandle_);
  }
  if (txHandle_ != nullptr) {
    i2s_channel_disable(txHandle_);
  }
  i2sEnabled_ = false;
}

bool AudioRecorder::configureEs8311Registers() {
  bool ok = true;

  // Clock & I2S setup for MCLK = 4.096 MHz, Fs = 16 kHz (256x), 16-bit Philips slave
  ok &= writeReg(0x45, 0x00);
  ok &= writeReg(0x01, 0x30);
  ok &= writeReg(0x02, 0x00); // pre_div=1, pre_multi=1
  ok &= writeReg(0x03, 0x10); // fs_mode=0 (Single Speed), adc_osr=0x10
  ok &= writeReg(0x04, 0x10); // dac_osr=0x10
  ok &= writeReg(0x05, 0x00); // adc_div=1, dac_div=1
  ok &= writeReg(0x06, 0x03); // bclk_div=4 (4 - 1 = 3)
  ok &= writeReg(0x07, 0x00); // lrck_h = 0x00
  ok &= writeReg(0x08, 0xFF); // lrck_l = 0xFF -> lrck_div = 256
  ok &= writeReg(0x09, 0x0C); // DAC SDP: 16-bit Philips I2S
  ok &= writeReg(0x0A, 0x0C); // ADC SDP: 16-bit Philips I2S

  // Soft reset and enable state machine + internal clocks
  ok &= writeReg(0x00, 0x1F);
  delay(20);
  ok &= writeReg(0x00, 0x80); // CSM_ON = 1, I2S slave mode
  ok &= writeReg(0x01, 0x3F); // Enable MCLK/BCLK/ADC/DAC clocks

  // Power up analog references, PGA, and ADC modulator
  ok &= writeReg(0x0D, 0x01);
  ok &= writeReg(0x0E, 0x02);
  ok &= writeReg(0x12, 0x00);
  ok &= writeReg(0x13, 0x10);

  // ADC high-pass DC offset filter + EQ bypass
  ok &= writeReg(0x1C, 0x6A);
  ok &= writeReg(0x37, 0x08);

  // Analog mic path (MIC1P-MIC1N, DMIC_ON=0, PGA +30 dB), ADC scale +24 dB, 0 dB vol
  ok &= writeReg(0x14, 0x1A);
  ok &= writeReg(0x16, 0x04);
  ok &= writeReg(0x17, 0xBF);
  ok &= writeReg(0x44, 0x08);

  // Keep DAC muted by default so recording never leaks noise to speaker
  ok &= writeReg(0x31, 0x60);
  ok &= writeReg(0x32, 0x00);

  return ok;
}

bool AudioRecorder::wakeCodec() {
  if (codecPowered_) {
    return true;
  }

  // CRITICAL on Waveshare V2: enable ES8311 power rail (active-LOW) BEFORE Wire.begin()
  pinMode(PIN_AUDIO_PWR, OUTPUT);
  digitalWrite(PIN_AUDIO_PWR, AUDIO_PWR_ON_LEVEL);
  pinMode(PIN_AUDIO_PA_CTRL, OUTPUT);
  digitalWrite(PIN_AUDIO_PA_CTRL, LOW);
  delay(20);

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL, 100000);

  if ((rxHandle_ == nullptr || txHandle_ == nullptr) && !initI2sFullDuplex()) {
    powerDownCodec();
    return false;
  }

  if (!enableI2s()) {
    powerDownCodec();
    return false;
  }
  delay(10);

  if (!configureEs8311Registers()) {
    Serial.println("[Audio] ERROR: Failed to configure ES8311 registers");
    powerDownCodec();
    return false;
  }

  codecPowered_ = true;
  return true;
}

void AudioRecorder::powerDownCodec() {
  // Always disable NS4150B speaker amplifier first to avoid turn-off pop
  pinMode(PIN_AUDIO_PA_CTRL, OUTPUT);
  digitalWrite(PIN_AUDIO_PA_CTRL, LOW);

  if (codecPowered_) {
    writeReg(0x31, 0x60);
    writeReg(0x32, 0x00);
  }

  disableI2s();

  if (codecPowered_) {
    writeReg(0x00, 0x00);
    writeReg(0x0D, 0xFC);
    writeReg(0x0E, 0xFF);
    Wire.end();
    codecPowered_ = false;
  }

  pinMode(PIN_AUDIO_PWR, OUTPUT);
  digitalWrite(PIN_AUDIO_PWR, AUDIO_PWR_OFF_LEVEL);
}

bool AudioRecorder::begin() {
  ready_ = false;
  codecPowered_ = false;

  // CRITICAL on Waveshare V2: enable ES8311 power rail (active-LOW) BEFORE Wire.begin()
  pinMode(PIN_AUDIO_PWR, OUTPUT);
  digitalWrite(PIN_AUDIO_PWR, AUDIO_PWR_ON_LEVEL);
  pinMode(PIN_AUDIO_PA_CTRL, OUTPUT);
  digitalWrite(PIN_AUDIO_PA_CTRL, LOW);
  delay(25);

  Wire.begin(PIN_I2C_SDA, PIN_I2C_SCL, 100000);
  codecPowered_ = true;

  uint8_t id1 = 0;
  uint8_t id2 = 0;
  uint8_t rev = 0;
  if (!readReg(0xFD, id1) || !readReg(0xFE, id2) || !readReg(0xFF, rev)) {
    Serial.println("[Audio] ERROR: ES8311 not responding on I2C (0x18)");
    powerDownCodec();
    return false;
  }
  chipIdHigh_ = id1;
  chipIdLow_ = id2;
  chipRev_ = rev;
  Serial.printf("[Audio] ES8311 detected: ID=0x%02X%02X rev=0x%02X\n", id1, id2, rev);
  if (id1 != 0x83 || id2 != 0x11) {
    Serial.println("[Audio] ERROR: Unexpected ES8311 chip ID");
    powerDownCodec();
    return false;
  }

  if (wavBuffer_ == nullptr) {
    wavBuffer_ = static_cast<uint8_t*>(ps_malloc(foxie_audio::WAV_BUFFER_BYTES));
    if (wavBuffer_ == nullptr) {
      Serial.println("[Audio] ERROR: Failed to allocate WAV buffer in PSRAM");
      powerDownCodec();
      return false;
    }
    Serial.printf("[Audio] PSRAM WAV buffer allocated: %u bytes (free PSRAM: %lu bytes)\n",
                  static_cast<unsigned>(foxie_audio::WAV_BUFFER_BYTES),
                  static_cast<unsigned long>(ESP.getFreePsram()));
  }

  if ((rxHandle_ == nullptr || txHandle_ == nullptr) && !initI2sFullDuplex()) {
    powerDownCodec();
    return false;
  }

  // Enable I2S clocks first so ES8311 PLL/state machine receives MCLK/BCLK/WS
  if (!enableI2s()) {
    powerDownCodec();
    return false;
  }
  delay(10);

  if (!configureEs8311Registers()) {
    Serial.println("[Audio] ERROR: Failed to configure ES8311 registers");
    powerDownCodec();
    return false;
  }

  // Startup probe: discard transient frame and verify live ADC samples
  delay(30);
  uint8_t probeBuf[PROBE_READ_BYTES];
  size_t probeRead = 0;
  i2s_channel_read(rxHandle_, probeBuf, sizeof(probeBuf), &probeRead, pdMS_TO_TICKS(150));
  probeRead = 0;
  i2s_channel_read(rxHandle_, probeBuf, sizeof(probeBuf), &probeRead, pdMS_TO_TICKS(150));

  int16_t peak = 0;
  uint16_t rms = 0;
  computePcmStats(probeBuf, probeRead, peak, rms);
  probeBytes_ = probeRead;
  probePeak_ = peak;
  probeRms_ = rms;
  Serial.printf("[Audio] Mic probe: read=%u B, peak=%d, rms=%u\n",
                static_cast<unsigned>(probeRead),
                peak,
                rms);

  // Power down codec immediately until user starts recording
  powerDownCodec();
  ready_ = true;
  return true;
}

void AudioRecorder::captureTaskTrampoline(void* arg) {
  static_cast<AudioRecorder*>(arg)->captureTaskLoop();
}

void AudioRecorder::captureTaskLoop() {
  taskRunning_ = true;

  while (recordingActive_ && pcmBytesWritten_ < foxie_audio::MAX_PCM_BYTES) {
    size_t remaining = foxie_audio::MAX_PCM_BYTES - pcmBytesWritten_;
    size_t toRead = (remaining < I2S_READ_CHUNK_BYTES) ? remaining : I2S_READ_CHUNK_BYTES;
    size_t bytesRead = 0;

    esp_err_t err = i2s_channel_read(
      rxHandle_,
      wavBuffer_ + foxie_audio::WAV_HEADER_SIZE + pcmBytesWritten_,
      toRead,
      &bytesRead,
      pdMS_TO_TICKS(100)
    );

    if (err == ESP_OK && bytesRead > 0) {
      pcmBytesWritten_ += static_cast<uint32_t>(bytesRead);
    }
  }

  if (pcmBytesWritten_ >= foxie_audio::MAX_PCM_BYTES) {
    reachedLimit_ = true;
    recordingActive_ = false;
  }

  captureTaskHandle_ = nullptr;
  taskRunning_ = false;
  vTaskDelete(nullptr);
}

bool AudioRecorder::startRecording() {
  if (!ready_ || wavBuffer_ == nullptr) {
    Serial.println("[Audio] startRecording rejected: audio not ready");
    return false;
  }
  if (recordingActive_ || taskRunning_) {
    return false;
  }

  if (!wakeCodec()) {
    Serial.println("[Audio] startRecording rejected: codec wake failed");
    return false;
  }

  pcmBytesWritten_ = 0;
  reachedLimit_ = false;

  // Discard initial transient frame (~32 ms)
  uint8_t discardBuf[PROBE_READ_BYTES];
  size_t discardRead = 0;
  i2s_channel_read(rxHandle_, discardBuf, sizeof(discardBuf), &discardRead, pdMS_TO_TICKS(100));

  recordingActive_ = true;
  BaseType_t created = xTaskCreate(
    captureTaskTrampoline,
    "audio_rec",
    4096,
    this,
    3,
    &captureTaskHandle_
  );

  if (created != pdPASS) {
    recordingActive_ = false;
    powerDownCodec();
    Serial.println("[Audio] ERROR: Failed to create audio_rec task");
    return false;
  }

  Serial.println("[Audio] Recording started");
  return true;
}

void AudioRecorder::writeWavHeader(uint32_t pcmBytes) {
  uint8_t* h = wavBuffer_;
  uint32_t byteRate =
    foxie_audio::SAMPLE_RATE * foxie_audio::CHANNELS * (foxie_audio::BITS_PER_SAMPLE / 8);
  uint16_t blockAlign = foxie_audio::CHANNELS * (foxie_audio::BITS_PER_SAMPLE / 8);

  memcpy(h + 0, "RIFF", 4);
  writeLe32(h + 4, 36 + pcmBytes);
  memcpy(h + 8, "WAVE", 4);
  memcpy(h + 12, "fmt ", 4);
  writeLe32(h + 16, 16); // PCM subchunk size
  writeLe16(h + 20, 1);  // AudioFormat = 1 (PCM)
  writeLe16(h + 22, foxie_audio::CHANNELS);
  writeLe32(h + 24, foxie_audio::SAMPLE_RATE);
  writeLe32(h + 28, byteRate);
  writeLe16(h + 32, blockAlign);
  writeLe16(h + 34, foxie_audio::BITS_PER_SAMPLE);
  memcpy(h + 36, "data", 4);
  writeLe32(h + 40, pcmBytes);
}

bool AudioRecorder::writeSilenceMs(uint16_t durationMs) {
  if (txHandle_ == nullptr || !i2sEnabled_) {
    return false;
  }
  uint32_t totalSamples = (foxie_audio::SAMPLE_RATE * static_cast<uint32_t>(durationMs)) / 1000U;
  int16_t zeroBuf[I2S_TX_CHUNK_SAMPLES] = {};
  uint32_t sent = 0;

  while (sent < totalSamples) {
    uint32_t remaining = totalSamples - sent;
    size_t chunkSamples = (remaining < I2S_TX_CHUNK_SAMPLES) ? remaining : I2S_TX_CHUNK_SAMPLES;
    size_t bytesToWrite = chunkSamples * sizeof(int16_t);
    size_t bytesWritten = 0;
    esp_err_t err =
      i2s_channel_write(txHandle_, zeroBuf, bytesToWrite, &bytesWritten, pdMS_TO_TICKS(150));
    if (err != ESP_OK || bytesWritten == 0) {
      return false;
    }
    sent += static_cast<uint32_t>(bytesWritten / sizeof(int16_t));
  }
  return true;
}

bool AudioRecorder::writeSineToneMs(float freqHz, uint16_t durationMs, int16_t peakAmp) {
  if (txHandle_ == nullptr || !i2sEnabled_) {
    return false;
  }
  uint32_t totalSamples = (foxie_audio::SAMPLE_RATE * static_cast<uint32_t>(durationMs)) / 1000U;
  if (totalSamples == 0) {
    return true;
  }

  uint32_t fadeSamples = (foxie_audio::SAMPLE_RATE * BEEP_FADE_MS) / 1000U;
  if (fadeSamples * 2U > totalSamples) {
    fadeSamples = totalSamples / 2U;
  }

  int16_t buf[I2S_TX_CHUNK_SAMPLES];
  float phase = 0.0f;
  float phaseInc = (TWO_PI_F * freqHz) / static_cast<float>(foxie_audio::SAMPLE_RATE);
  uint32_t sampleIdx = 0;

  while (sampleIdx < totalSamples) {
    uint32_t remaining = totalSamples - sampleIdx;
    size_t chunkSamples = (remaining < I2S_TX_CHUNK_SAMPLES) ? remaining : I2S_TX_CHUNK_SAMPLES;

    for (size_t i = 0; i < chunkSamples; i++) {
      uint32_t idx = sampleIdx + static_cast<uint32_t>(i);
      float env = 1.0f;
      if (fadeSamples > 0) {
        if (idx < fadeSamples) {
          env = static_cast<float>(idx) / static_cast<float>(fadeSamples);
        } else if (idx >= (totalSamples - fadeSamples)) {
          env = static_cast<float>(totalSamples - 1U - idx) / static_cast<float>(fadeSamples);
        }
      }

      buf[i] = static_cast<int16_t>(sinf(phase) * static_cast<float>(peakAmp) * env);
      phase += phaseInc;
      if (phase >= TWO_PI_F) {
        phase -= TWO_PI_F;
      }
    }

    size_t bytesToWrite = chunkSamples * sizeof(int16_t);
    size_t bytesWritten = 0;
    esp_err_t err =
      i2s_channel_write(txHandle_, buf, bytesToWrite, &bytesWritten, pdMS_TO_TICKS(150));
    if (err != ESP_OK || bytesWritten == 0) {
      return false;
    }
    sampleIdx += static_cast<uint32_t>(chunkSamples);
  }
  return true;
}

bool AudioRecorder::playBeepInternal(foxie_audio::BeepTone tone) {
  if (tone == foxie_audio::BeepTone::None) {
    return true;
  }
  if (!codecPowered_ || !i2sEnabled_ || txHandle_ == nullptr) {
    return false;
  }

  bool ok = true;
  ok &= writeSilenceMs(16);
  ok &= writeReg(0x31, 0x00); // Unmute DAC DSM/DEM
  ok &= writeReg(0x32, BEEP_DAC_VOL);

  digitalWrite(PIN_AUDIO_PA_CTRL, HIGH);
  ok &= writeSilenceMs(15);

  if (tone == foxie_audio::BeepTone::RecordDone) {
    ok &= writeSineToneMs(880.0f, 60, BEEP_PEAK_AMP);
    ok &= writeSilenceMs(15);
    ok &= writeSineToneMs(1175.0f, 85, BEEP_PEAK_AMP);
  } else if (tone == foxie_audio::BeepTone::RecordCancel) {
    ok &= writeSineToneMs(520.0f, 70, BEEP_PEAK_AMP);
  }

  ok &= writeSilenceMs(30);

  // Disable speaker amplifier BEFORE muting DAC to prevent clicks/pops
  digitalWrite(PIN_AUDIO_PA_CTRL, LOW);
  delay(5);
  writeReg(0x31, 0x60);
  writeReg(0x32, 0x00);

  return ok;
}

bool AudioRecorder::playBeep(foxie_audio::BeepTone tone) {
  if (!ready_ || recordingActive_ || taskRunning_ || tone == foxie_audio::BeepTone::None) {
    return false;
  }

  bool wasPowered = codecPowered_;
  if (!wasPowered && !wakeCodec()) {
    return false;
  }

  bool ok = playBeepInternal(tone);
  if (!wasPowered) {
    powerDownCodec();
  }
  return ok;
}

bool AudioRecorder::stopRecording(
  foxie_audio::CaptureStats& outStats,
  foxie_audio::BeepTone endBeep
) {
  outStats = {};
  if (!ready_ || wavBuffer_ == nullptr) {
    return false;
  }

  recordingActive_ = false;
  uint32_t waitStart = millis();
  while (taskRunning_ && (millis() - waitStart) < 350) {
    delay(5);
  }

  uint32_t pcmBytes = pcmBytesWritten_;
  // Keep sample alignment even (16-bit mono = 2 bytes/sample)
  pcmBytes &= ~static_cast<uint32_t>(1);
  pcmBytesWritten_ = pcmBytes;

  writeWavHeader(pcmBytes);

  uint32_t bytesPerSec =
    foxie_audio::SAMPLE_RATE * foxie_audio::CHANNELS * (foxie_audio::BITS_PER_SAMPLE / 8);
  outStats.pcmBytes = pcmBytes;
  outStats.wavBytes = static_cast<uint32_t>(foxie_audio::WAV_HEADER_SIZE) + pcmBytes;
  outStats.durationMs = (bytesPerSec > 0) ? ((pcmBytes * 1000ULL) / bytesPerSec) : 0;
  outStats.reachedLimit = reachedLimit_;
  computePcmStats(
    wavBuffer_ + foxie_audio::WAV_HEADER_SIZE,
    pcmBytes,
    outStats.peakAbs,
    outStats.rms
  );

  Serial.printf("[Audio] Recorded %lu ms (%lu B WAV, peak=%d, rms=%u)\n",
                static_cast<unsigned long>(outStats.durationMs),
                static_cast<unsigned long>(outStats.wavBytes),
                outStats.peakAbs,
                outStats.rms);

  if (endBeep != foxie_audio::BeepTone::None && codecPowered_ && i2sEnabled_) {
    foxie_audio::BeepTone effectiveTone =
      (endBeep == foxie_audio::BeepTone::RecordDone && pcmBytes < foxie_audio::MIN_VALID_PCM_BYTES)
        ? foxie_audio::BeepTone::RecordCancel
        : endBeep;
    playBeepInternal(effectiveTone);
  }

  powerDownCodec();
  return true;
}

void AudioRecorder::prepareForDeepSleep() {
  if (recordingActive_ || taskRunning_) {
    foxie_audio::CaptureStats discarded;
    stopRecording(discarded);
  }

  powerDownCodec();

  if (txHandle_ != nullptr) {
    i2s_del_channel(txHandle_);
    txHandle_ = nullptr;
  }
  if (rxHandle_ != nullptr) {
    i2s_del_channel(rxHandle_);
    rxHandle_ = nullptr;
  }
  i2sEnabled_ = false;

  ready_ = false;
}
