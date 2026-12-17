// ============================================================
// "Dead man's switch" figyelő.
//
// MIÉRT KELL: a feltöltést a Windows Task Scheduler "<TaskNév>-Trigger"
// taskja indítja óránként. Ha ez a task EL SEM INDUL (pl. a futtató
// domain fiók jelszava megváltozott/lejárt, és a Task Scheduler még a
// régi jelszóval próbál bejelentkezni; vagy a taskot letiltották), a
// mi kódunk egyetlen sora sem fut le - így se napi log, se hiba e-mail
// nem keletkezik, a feltöltés pedig napokig csendben áll. (Pontosan
// ez történt 2026-12-15 után egy jelszócsere miatt.)
//
// HOGYAN MŰKÖDIK: a mindig futó webszerver (server.js) 5 percenként
// megnézi a LOG\last-run.json "életjel" fájlt, amit minden befejezett
// feltöltési futás frissít (lásd uploader.js, writeHeartbeat). Ha az
// utolsó futás régebbi, mint WATCHDOG_MAX_MINUTES perc, riasztó
// e-mailt küld. Amíg a kimaradás tart, WATCHDOG_REPEAT_HOURS óránként
// megismétli a riasztást; amikor a futások újraindulnak, egy
// "helyreállt" e-mailt is küld.
//
// KORLÁT: ez a figyelő is a webszerver folyamatban fut. Ha a webszerver
// maga sem fut (pl. a jelszócsere UTÁN a gép újraindult, és a webszerver
// task sem tudott elindulni), ez sem tud szólni. Jelszócsere után ezért
// MINDKÉT taskban frissíteni kell a jelszót.
// ============================================================

import fs from "fs/promises";
import os from "os";
import path from "path";
import { heartbeatFile, notifyFailure, writeLog } from "./uploader.js";

// Milyen gyakran nézzük meg az életjelet (alapból 5 perc). A
// WATCHDOG_CHECK_SECONDS env változó csak teszteléshez kell (hogy ne
// kelljen 5 percet várni) - élesben nem kell beállítani.
const CHECK_INTERVAL_MS =
  (Number(process.env.WATCHDOG_CHECK_SECONDS) || 300) * 1000;

// Ide mentjük, hogy mikor riasztottunk utoljára - fájlba, hogy a
// webszerver újraindulása (pl. a _run.bat automatikus újraindítása)
// után ne küldjön azonnal újra ugyanarról a kimaradásról e-mailt.
function stateFile() {
  return path.join(path.dirname(heartbeatFile()), "watchdog-state.json");
}

// JSON fájl beolvasása; ha nincs vagy hibás, null (nem dobunk hibát).
async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch {
    return null;
  }
}

async function writeJson(file, data) {
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(data), "utf8");
  } catch (err) {
    console.error("[watchdog] Failed to write state:", err.message || err);
  }
}

// Időpont olvasható, helyi (magyar) formában az e-mailekbe.
function fmt(date) {
  return date.toLocaleString("hu-HU", { timeZone: "Europe/Budapest" });
}

// Pozitív szám beolvasása env változóból; 0 / negatív is érvényes
// (a hívó dönti el, mit jelent), csak a nem szám értéket cseréljük
// az alapértelmezésre.
function numEnv(name, def) {
  const v = Number(process.env[name]);
  return process.env[name] !== undefined && process.env[name] !== "" && !Number.isNaN(v)
    ? v
    : def;
}

export function startWatchdog() {
  // Alapértelmezés: 150 perc = óránkénti trigger mellett 2 kimaradt
  // futás + ráhagyás. Ha a trigger gyakorisága eltér, ezt is igazítsd!
  // 0 vagy negatív érték = a figyelő ki van kapcsolva.
  const maxMinutes = numEnv("WATCHDOG_MAX_MINUTES", 150);
  const repeatHours = numEnv("WATCHDOG_REPEAT_HOURS", 6);

  if (maxMinutes <= 0) {
    console.log("[watchdog] Kikapcsolva (WATCHDOG_MAX_MINUTES <= 0).");
    return;
  }

  // Ha még egyáltalán nincs életjel fájl (pl. friss telepítés, vagy az
  // első indulás ezzel a verzióval), a szerver indulásától számolunk -
  // így nem riaszt azonnal, de ha onnan sem jön futás, akkor igen.
  const serverStartedAt = new Date();
  const watchDir = process.env.WATCH_DIR || "(ismeretlen WATCH_DIR)";
  let checking = false;

  async function check() {
    if (checking) return; // egy lassú e-mail küldés miatt se fusson két ellenőrzés egymásba
    checking = true;
    try {
      const heartbeat = await readJson(heartbeatFile());
      const lastRun = heartbeat?.finishedAt ? new Date(heartbeat.finishedAt) : null;
      const baseline = lastRun && !Number.isNaN(lastRun.getTime()) ? lastRun : serverStartedAt;
      const now = new Date();
      const staleMinutes = Math.floor((now - baseline) / 60_000);

      const state = (await readJson(stateFile())) || {};
      const lastAlertAt = state.alertedAt ? new Date(state.alertedAt) : null;

      if (staleMinutes > maxMinutes) {
        // Kimaradás van. Riasztunk, ha még nem tettük, vagy ha az
        // előző riasztás óta eltelt WATCHDOG_REPEAT_HOURS óra.
        const repeatDue =
          !lastAlertAt ||
          (repeatHours > 0 && now - lastAlertAt >= repeatHours * 60 * 60 * 1000);
        if (!repeatDue) return;

        const lastRunText = lastRun
          ? fmt(lastRun)
          : `nincs adat (a webszerver ${fmt(serverStartedAt)} óta fut, azóta nem volt futás)`;
        const hours = Math.floor(staleMinutes / 60);
        const msg = `WATCHDOG: no upload run for ${staleMinutes} minutes (last run: ${lastRun ? lastRun.toISOString() : "none"})`;
        console.warn(`[watchdog] ${msg}`);
        if (process.env.WATCH_DIR) await writeLog(process.env.WATCH_DIR, msg);

        await notifyFailure(
          watchDir,
          [
            "A feltöltést indító \"<TaskNév>-Trigger\" scheduled task valószínűleg el sem indul.",
            "Leggyakoribb ok: megváltozott vagy lejárt a futtató fiók jelszava. Javítás (rendszergazdaként, MINDKÉT taskra):",
            "    schtasks /change /tn \"<TaskNév>-Trigger\" /ru <DOMAIN\\fiók> /rp *",
            "    schtasks /change /tn \"<TaskNév>\" /ru <DOMAIN\\fiók> /rp *",
            "Ellenőrzés: Task Scheduler -> <TaskNév>-Trigger -> Last Run Result (0x8007052E = rossz jelszó).",
            "Egyéb lehetséges ok: a task le van tiltva, vagy egy futás beragadt.",
            `Szerver: ${os.hostname()}, app mappa: ${process.env.APP_DIR || process.cwd()}`,
          ],
          {
            subject: `[WHC FTP Uploader] ${hours} órája nem futott feltöltés - ${os.hostname()}`,
            intro: `Az utolsó feltöltési futás: ${lastRunText}. Azóta ${staleMinutes} perc telt el (riasztási küszöb: ${maxMinutes} perc).`,
            listTitle: "Teendők:",
          }
        );
        // Akkor is rögzítjük a riasztás idejét, ha az e-mail nem ment
        // ki - különben 5 percenként újrapróbálná, és teleírná a logot.
        // A következő próbálkozás WATCHDOG_REPEAT_HOURS múlva jön.
        await writeJson(stateFile(), { alertedAt: now.toISOString() });
      } else if (lastAlertAt) {
        // A futások újraindultak egy korábbi riasztás után -> jelezzük,
        // hogy nem kell tovább foglalkozni vele.
        const msg = `WATCHDOG: upload runs resumed (last run: ${baseline.toISOString()})`;
        console.log(`[watchdog] ${msg}`);
        if (process.env.WATCH_DIR) await writeLog(process.env.WATCH_DIR, msg);
        await notifyFailure(
          watchDir,
          [`Szerver: ${os.hostname()}`],
          {
            subject: `[WHC FTP Uploader] A feltöltés ismét fut - ${os.hostname()}`,
            intro: `A korábban jelzett kimaradás megszűnt, az utolsó feltöltési futás: ${fmt(baseline)}.`,
            listTitle: "Részletek:",
          }
        );
        await writeJson(stateFile(), {});
      }
    } catch (err) {
      // A figyelő hibája sose döntse le a webszervert.
      console.error("[watchdog] Check failed:", err.message || err);
    } finally {
      checking = false;
    }
  }

  // unref(): a figyelő időzítője magában ne tartsa életben a folyamatot.
  setInterval(check, CHECK_INTERVAL_MS).unref();
  console.log(
    `[watchdog] Elindult: riasztás, ha ${maxMinutes} percnél régebben volt feltöltési futás (ellenőrzés ${CHECK_INTERVAL_MS / 1000} mp-enként).`
  );
}
