// Egyszerű health check végpont - azt jelzi, hogy a Next.js szerver
// fut és válaszol, valamint hogy mikor fejeződött be az utolsó
// feltöltési futás (a LOG\last-run.json életjel fájlból, amit a dead
// man's switch figyelő is használ). Az FTP kapcsolatot nem ellenőrzi.
import fs from "fs/promises";
import { heartbeatFile } from "../../../server/uploader.js";

// Minden hívásnál frissen olvassuk - ne cache-elje/előre renderelje a Next.
export const dynamic = "force-dynamic";

export async function GET() {
  let lastRun = null;
  try {
    lastRun = JSON.parse(await fs.readFile(heartbeatFile(), "utf8"));
  } catch {
    // még nem volt futás (vagy nem olvasható) - null marad
  }
  return Response.json({ ok: true, ts: new Date().toISOString(), lastRun });
}
