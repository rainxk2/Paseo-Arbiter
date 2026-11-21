// The final report is built into RUNDIR/report: one picture per part (each task, then the
// diagram), a PDF with the same parts one per page, and any video given for a part. Titles and
// footers are left out and the two working files are removed. Building needs Edge or Chrome and a
// connection; without them the script exits 2, touches nothing, and this suite reports a skip.
import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TEST_ROOTS } from "./test-roots.mjs";

const script = path.join(TEST_ROOTS.skills, "orchestration", "build-report.mjs");
const run = mkdtempSync(path.join(os.tmpdir(), "build-report-test-"));
// A scene drawn the way the operator does not want it: straight lines (roughness 0) and Helvetica
// (font 2). The build must turn both back into the hand-drawn look.
const base = {
  angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2,
  strokeStyle: "solid", roughness: 0, opacity: 100, groupIds: [], frameId: null, index: null, roundness: null,
  seed: 7, version: 1, versionNonce: 7, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
};
const label = { ...base, type: "text", fontSize: 20, fontFamily: 2, textAlign: "center", verticalAlign: "middle", autoResize: true, lineHeight: 1.25 };
const scene = {
  type: "excalidraw",
  version: 2,
  elements: [
    { ...base, id: "a", type: "rectangle", x: 0, y: 0, width: 220, height: 90, backgroundColor: "#a5d8ff", roundness: { type: 3 }, boundElements: [{ id: "at", type: "text" }] },
    { ...label, id: "at", x: 40, y: 32, width: 140, height: 25, text: "Build", originalText: "Build", containerId: "a" },
    { ...base, id: "c", type: "arrow", x: 226, y: 45, width: 188, height: 0, points: [[0, 0], [188, 0]], roundness: { type: 2 }, startBinding: null, endBinding: null, startArrowhead: null, endArrowhead: "arrow", elbowed: false },
  ],
  appState: { viewBackgroundColor: "#ffffff" },
  files: {},
};
const html = path.join(run, "report.html");
const sceneFile = path.join(run, "report.excalidraw");
// A 1x1 PNG, so the page has a picture to load from a relative path.
writeFileSync(path.join(run, "shot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
writeFileSync(path.join(run, "demo.webm"), "not really a video");
writeFileSync(sceneFile, JSON.stringify(scene));
const page =
  '<html><body><main style="padding:40px"><header><h1>Title</h1></header>' +
  '<section><h2>t001</h2><img src="shot.png" width="200" height="100"></section>' +
  '<section><h2>t002</h2><p>second task</p></section>' +
  '<div id="diagram"></div><footer>closing</footer></main></body></html>';
writeFileSync(html, page);
const out = path.join(run, "report");
const pngSize = (f) => {
  const b = readFileSync(f);
  assert.equal(b.subarray(1, 4).toString(), "PNG", `${f} is a PNG`);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
};

try {
  const built = spawnSync(process.execPath, [script, run, "--pr", "12", "--video", "2=demo.webm", "--pr", "3"], { encoding: "utf8" });
  if (built.status === 2) {
    assert.equal(readFileSync(html, "utf8"), page, "a report that could not be built leaves its working files");
    assert.ok(!existsSync(out), "  and writes nothing");
    console.log(`build-report checks skipped: ${built.stderr.trim()}`);
  } else {
    assert.equal(built.status, 0, built.stderr);
    assert.deepEqual(
      readdirSync(out).sort(),
      ["report-pr_3_12.pdf", "report_1.png", "report_2.png", "report_3.png", "vreport_2.webm"],
      "one picture per task and one for the diagram, no picture for the title, the PDF named after its pull requests smallest first, and the video for part 2",
    );
    const pdf = readFileSync(path.join(out, "report-pr_3_12.pdf")).toString("latin1");
    assert.ok(pdf.startsWith("%PDF-"), "the PDF is a PDF");
    assert.ok(pdf.includes("Excalifont"), "the diagram's text is in the handwriting font even though the scene asked for Helvetica");
    assert.equal((pdf.match(/\/Type\s*\/Page[^s]/g) || []).length, 3, "the PDF has one page per part");
    // Pictures are 2 device pixels per CSS pixel; a PDF page is 0.75pt per CSS pixel.
    const boxes = [...pdf.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/g)].map((m) => [Number(m[1]), Number(m[2])]);
    [1, 2, 3].forEach((n, i) => {
      const [w, h] = pngSize(path.join(out, `report_${n}.png`));
      assert.equal(w, 2200, `picture ${n} has the fixed width`);
      assert.ok(Math.abs(boxes[i][0] - (w / 2) * 0.75) < 1 && Math.abs(boxes[i][1] - (h / 2) * 0.75) < 1, `PDF page ${n} is exactly the size of picture ${n}`);
    });
    assert.equal(readFileSync(path.join(out, "vreport_2.webm"), "utf8"), "not really a video", "the video is copied as given");
    assert.ok(!existsSync(html) && !existsSync(sceneFile), "the two working files are removed");

    writeFileSync(sceneFile, JSON.stringify(scene));
    writeFileSync(html, page);
    assert.equal(spawnSync(process.execPath, [script, run]).status, 0, "a rebuild without pull requests succeeds");
    assert.deepEqual(readdirSync(out).filter((n) => n.endsWith(".pdf")), ["report.pdf"], "  and replaces the named PDF with report.pdf");

    writeFileSync(sceneFile, JSON.stringify(scene));
    writeFileSync(html, page.replace("shot.png", "gone.png"));
    const broken = spawnSync(process.execPath, [script, run], { encoding: "utf8" });
    assert.equal(broken.status, 1, "a picture the page cannot find fails the build");
    assert.match(broken.stderr, /gone\.png/, "  and the failure names it");
    assert.ok(existsSync(html), "  and the working files stay for a fix");
    const far = spawnSync(process.execPath, [script, run, "--video", "9=demo.webm"], { encoding: "utf8" });
    assert.equal(far.status, 1, "a video for a part the report does not have fails the build");
    console.log("all build-report checks passed");
  }
} finally {
  rmSync(run, { recursive: true, force: true });
}
