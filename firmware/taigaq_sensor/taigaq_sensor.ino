/*
  Тайғақ — датчик риска гололёда (прототип)
  Плата: ESP32-WROOM-32 (Dev Board)
  Датчики на шине I2C (SDA = GPIO 21, SCL = GPIO 22, питание 3V3):
    - GY-906 (MLX90614): температура поверхности, адрес 0x5A
    - SHT30: температура и влажность воздуха, адрес 0x44

  Что делает:
    1. Раз в SEND_INTERVAL_MS снимает 5 замеров и усредняет их.
    2. Считает точку росы по формуле Магнуса.
    3. Определяет уровень риска гололёда: green / yellow / red.
    4. Отправляет JSON на сервер (Google Apps Script) по Wi-Fi.
    5. Встроенный светодиод горит, когда риск red, и мигает при yellow.

  Библиотеки (Arduino IDE → Менеджер библиотек):
    - "Adafruit MLX90614 Library"
    - "Adafruit SHT31 Library" (работает и с SHT30)
  Плата: "ESP32 Dev Module" (пакет esp32 от Espressif).
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <math.h>
#include <Adafruit_MLX90614.h>
#include <Adafruit_SHT31.h>

// ================== НАСТРОЙКИ: заполните перед загрузкой ==================
const char* WIFI_SSID   = "ВАШ_WIFI";
const char* WIFI_PASS   = "ВАШ_ПАРОЛЬ";
const char* SERVER_URL  = "https://script.google.com/macros/s/ВАШ_ID/exec";
const char* API_TOKEN   = "ВАШ_ТОКЕН";   // тот же, что в Apps Script
const char* DEVICE_ID   = "taigaq-01";           // свой номер для каждого датчика
const float LAT         = 51.1280;               // координаты точки установки
const float LON         = 71.4300;               // (возьмите в 2ГИС: долгое нажатие на карту)

const unsigned long SEND_INTERVAL_MS = 5UL * 60UL * 1000UL;  // 5 минут
const int   SAMPLES          = 5;      // сколько замеров усреднять
const int   SAMPLE_DELAY_MS  = 1000;   // пауза между замерами

// Пороги правила риска (уточняйте по фото-отметкам жителей)
const float RED_SURFACE_MAX    = 0.0;   // поверхность не теплее 0 °C
const float DEW_MARGIN         = 0.0;   // поверхность не теплее точки росы + запас
const float YELLOW_SURFACE_MAX = 2.0;   // поверхность до +2 °C
const float YELLOW_RH_MIN      = 85.0;  // и влажность от 85 %

const int I2C_SDA = 21;
const int I2C_SCL = 22;
const int LED_PIN = 2;                  // встроенный светодиод на большинстве плат
// ==========================================================================

Adafruit_MLX90614 mlx;
Adafruit_SHT31    sht;
bool mlxOk = false;
bool shtOk = false;

struct Reading {
  float surfaceC;   // температура поверхности
  float airC;       // температура воздуха
  float humidity;   // относительная влажность, %
  float dewPointC;  // точка росы
  const char* risk; // green / yellow / red / unknown
  String errors;    // список проблем с датчиками
};

const char* currentRisk = "unknown";
unsigned long lastSend = 0;

// ---------- Точка росы (формула Магнуса) ----------
float dewPoint(float tC, float rh) {
  if (isnan(tC) || isnan(rh) || rh <= 0.0) return NAN;
  const float a = 17.62, b = 243.12;
  float gamma = log(rh / 100.0) + (a * tC) / (b + tC);
  return (b * gamma) / (a - gamma);
}

// ---------- Правило риска гололёда ----------
// Прибор видит только текущие условия. Сервер дополнительно учитывает
// прогноз погоды (переход через 0 °C, осадки) и может повысить уровень.
const char* classifyRisk(float surfaceC, float dewC, float rh) {
  if (isnan(surfaceC)) return "unknown";
  bool condensing = !isnan(dewC) && surfaceC <= dewC + DEW_MARGIN;
  if (surfaceC <= RED_SURFACE_MAX && condensing) return "red";
  if (surfaceC <= YELLOW_SURFACE_MAX &&
      ((!isnan(rh) && rh >= YELLOW_RH_MIN) || condensing)) return "yellow";
  return "green";
}

// ---------- Чтение датчиков с усреднением ----------
Reading readSensors() {
  float sSum = 0, aSum = 0, hSum = 0;
  int sN = 0, aN = 0, hN = 0;

  for (int i = 0; i < SAMPLES; i++) {
    if (mlxOk) {
      float s = mlx.readObjectTempC();
      if (!isnan(s) && s > -70 && s < 380) { sSum += s; sN++; }
    }
    if (shtOk) {
      float t = sht.readTemperature();
      float h = sht.readHumidity();
      if (!isnan(t)) { aSum += t; aN++; }
      if (!isnan(h)) { hSum += h; hN++; }
    }
    delay(SAMPLE_DELAY_MS);
  }

  Reading r;
  r.surfaceC = sN ? sSum / sN : NAN;
  r.airC     = aN ? aSum / aN : NAN;
  r.humidity = hN ? hSum / hN : NAN;
  r.dewPointC = dewPoint(r.airC, r.humidity);
  r.risk = classifyRisk(r.surfaceC, r.dewPointC, r.humidity);

  r.errors = "";
  if (!mlxOk || sN == 0) r.errors += "mlx90614;";
  if (!shtOk || aN == 0 || hN == 0) r.errors += "sht30;";
  return r;
}

// Число в JSON: NaN превращаем в null
String jsonNum(float v, int digits = 2) {
  if (isnan(v)) return "null";
  return String(v, digits);
}

String buildJson(const Reading& r) {
  String j = "{";
  j += "\"token\":\"" + String(API_TOKEN) + "\",";
  j += "\"device_id\":\"" + String(DEVICE_ID) + "\",";
  j += "\"lat\":" + String(LAT, 6) + ",";
  j += "\"lon\":" + String(LON, 6) + ",";
  j += "\"surface_c\":" + jsonNum(r.surfaceC) + ",";
  j += "\"air_c\":" + jsonNum(r.airC) + ",";
  j += "\"humidity\":" + jsonNum(r.humidity, 1) + ",";
  j += "\"dew_point_c\":" + jsonNum(r.dewPointC) + ",";
  j += "\"risk\":\"" + String(r.risk) + "\",";
  j += "\"rssi\":" + String(WiFi.RSSI()) + ",";
  j += "\"uptime_s\":" + String(millis() / 1000) + ",";
  j += "\"errors\":\"" + r.errors + "\"";
  j += "}";
  return j;
}

// ---------- Wi-Fi ----------
bool ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return true;
  Serial.print("Wi-Fi: подключаюсь к "); Serial.println(WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 20000) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("Wi-Fi: OK, IP "); Serial.println(WiFi.localIP());
    return true;
  }
  Serial.println("Wi-Fi: не удалось подключиться, попробую в следующий раз");
  return false;
}

// ---------- Отправка на сервер ----------
bool sendReading(const String& body) {
  if (!ensureWifi()) return false;

  WiFiClientSecure client;
  client.setInsecure();  // прототип: без проверки сертификата

  HTTPClient http;
  http.setFollowRedirects(HTTPC_FORCE_FOLLOW_REDIRECTS);  // Apps Script отвечает редиректом
  http.setTimeout(15000);
  if (!http.begin(client, SERVER_URL)) {
    Serial.println("HTTP: не удалось начать запрос");
    return false;
  }
  http.addHeader("Content-Type", "application/json");
  int code = http.POST(body);
  String resp = http.getString();
  http.end();

  Serial.printf("HTTP: код %d, ответ: %s\n", code, resp.c_str());
  return code > 0 && code < 400;
}

// ---------- Светодиод ----------
void updateLed() {
  if (strcmp(currentRisk, "red") == 0) {
    digitalWrite(LED_PIN, HIGH);
  } else if (strcmp(currentRisk, "yellow") == 0) {
    digitalWrite(LED_PIN, (millis() / 500) % 2);  // мигает раз в секунду
  } else {
    digitalWrite(LED_PIN, LOW);
  }
}

void printReading(const Reading& r) {
  Serial.println("---- Замер ----");
  Serial.printf("Поверхность: %s °C\n", jsonNum(r.surfaceC).c_str());
  Serial.printf("Воздух:      %s °C\n", jsonNum(r.airC).c_str());
  Serial.printf("Влажность:   %s %%\n", jsonNum(r.humidity, 1).c_str());
  Serial.printf("Точка росы:  %s °C\n", jsonNum(r.dewPointC).c_str());
  Serial.printf("Риск:        %s\n", r.risk);
  if (r.errors.length()) Serial.printf("Ошибки:      %s\n", r.errors.c_str());
}

void measureAndSend() {
  Reading r = readSensors();
  currentRisk = r.risk;
  printReading(r);
  String body = buildJson(r);
  Serial.println(body);
  sendReading(body);
}

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("\nТайғақ: запуск");

  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);

  Wire.begin(I2C_SDA, I2C_SCL);

  mlxOk = mlx.begin();
  Serial.println(mlxOk ? "GY-906 (MLX90614): найден" : "GY-906 (MLX90614): НЕ найден, проверьте провода");

  shtOk = sht.begin(0x44);
  Serial.println(shtOk ? "SHT30: найден" : "SHT30: НЕ найден, проверьте провода и адрес 0x44");

  ensureWifi();
  measureAndSend();
  lastSend = millis();
}

void loop() {
  if (millis() - lastSend >= SEND_INTERVAL_MS) {
    lastSend = millis();
    measureAndSend();
  }
  updateLed();
  delay(50);
}
