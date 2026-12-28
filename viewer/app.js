import * as THREE from "/potree/libs/three.js/build/three.module.js";

const PROJECT = decodeURIComponent(location.pathname.split("/")[2]);
const BASE = `/projects/${encodeURIComponent(PROJECT)}`;
const api = (p) => `/api/${encodeURIComponent(PROJECT)}${p}`;

const $ = (id) => document.getElementById(id);
const getJSON = async (url) => {
	const r = await fetch(url);
	if (!r.ok) throw new Error(`${url}: ${r.status}`);
	return r.json();
};

// ---------------------------------------------------------------- viewer
const viewer = new Potree.Viewer($("potree_render_area"));
window.viewer = viewer;
viewer.setEDLEnabled(false);
viewer.setFOV(70);
viewer.setPointBudget(3_000_000);
viewer.setBackground("gradient");
viewer.loadGUI(() => viewer.setLanguage("en"));

const [me, meta, panos, map, pois] = await Promise.all([
	getJSON("/api/me"),
	getJSON(`${BASE}/project.json`),
	getJSON(`${BASE}/data/panos.json`),
	getJSON(`${BASE}/data/map.json`),
	getJSON(api("/pois")),
]);
$("projTitle").textContent = meta.title || PROJECT;
const IS_ADMIN = me.role === "admin";
$("btnAddPoi").hidden = !IS_ADMIN; // clients are read-only (the server enforces it too)
document.title = `${meta.title || PROJECT} · תלם מדידות הנדסיות`;
const panoById = new Map(panos.map((p) => [p.id, p]));

const loadCloud = (dir, name) => new Promise(async (resolve) => {
	const head = await fetch(`${BASE}/${dir}/metadata.json`, { method: "HEAD" }).catch(() => null);
	if (!head || !head.ok) return resolve(null);
	Potree.loadPointCloud(`${BASE}/${dir}/metadata.json`, name, (e) => {
		if (!e || !e.pointcloud) return resolve(null);
		const pc = e.pointcloud;
		pc.material.size = 1;
		pc.material.pointSizeType = Potree.PointSizeType.ADAPTIVE;
		pc.material.shape = Potree.PointShape.CIRCLE;
		pc.material.activeAttributeName = "rgba";
		viewer.scene.addPointCloud(pc);
		resolve(pc);
	});
});
// "cloud" = below ceiling height, "cloud_top" = ceiling (optional: older projects have none)
const [cloud, ceiling] = await Promise.all([loadCloud("cloud", "cloud"), loadCloud("cloud_top", "ceiling")]);
if (!cloud) throw new Error("point cloud failed to load");

// ---------------------------------------------------------------- panorama objects
const scene = viewer.scene.scene;

/** Sphere whose texture mapping follows the E57 spherical convention:
 *  u = (π − azimuth) / 2π, v = (π/2 − elevation) / π, in the camera's own frame. */
function panoGeometry(radius = 2, segW = 128, segH = 64) {
	const pos = [], uv = [], idx = [];
	for (let j = 0; j <= segH; j++) {
		const v = j / segH, el = Math.PI / 2 - Math.PI * v;
		for (let i = 0; i <= segW; i++) {
			const u = i / segW, az = Math.PI - 2 * Math.PI * u;
			pos.push(radius * Math.cos(el) * Math.cos(az), radius * Math.cos(el) * Math.sin(az), radius * Math.sin(el));
			uv.push(u, 1 - v);
		}
	}
	for (let j = 0; j < segH; j++) {
		for (let i = 0; i < segW; i++) {
			const a = j * (segW + 1) + i, b = a + segW + 1;
			idx.push(a, b, a + 1, b, b + 1, a + 1);
		}
	}
	const g = new THREE.BufferGeometry();
	g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
	g.setAttribute("uv", new THREE.Float32BufferAttribute(uv, 2));
	g.setIndex(idx);
	return g;
}

const sphereMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, depthTest: false, depthWrite: false });
const sphere = new THREE.Mesh(panoGeometry(), sphereMat);
sphere.renderOrder = -1000; // drawn first in the scene pass, over the point cloud
sphere.visible = false;
sphere.frustumCulled = false;
scene.add(sphere);

// markers above the floor (cloud mode) and discs on the floor (pano mode)
const markerGeo = new THREE.SphereGeometry(0.13, 16, 12);
const markerMat = new THREE.MeshBasicMaterial({ color: 0xd4a452 });
const markerHot = new THREE.MeshBasicMaterial({ color: 0xb8862e });
const discGeo = new THREE.CircleGeometry(0.22, 32);
// discs skip the depth test: which ones are visible is decided by line of sight (updateDiscs)
const discMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.7, depthTest: false });
const discHot = new THREE.MeshBasicMaterial({ color: 0xd4a452, transparent: true, opacity: 0.9, depthTest: false });
const markers = new THREE.Group(), discs = new THREE.Group();
for (const p of panos) {
	const m = new THREE.Mesh(markerGeo, markerMat);
	m.position.set(...p.position);
	m.userData.pano = p;
	markers.add(m);
	const d = new THREE.Mesh(discGeo, discMat);
	d.position.set(p.position[0], p.position[1], p.floor + 0.04);
	d.userData.pano = p;
	d.renderOrder = 10;
	discs.add(d);
}
discs.visible = false;
scene.add(markers, discs);

// ---------------------------------------------------------------- pano look-around controls
class PanoControls extends Potree.EventDispatcher {
	constructor(viewer) {
		super();
		this.viewer = viewer;
		this.sceneControls = new THREE.Scene();
		this.enabled = false;
		this.addEventListener("drag", (e) => {
			if (e.drag.object !== null) return; // dragging a measurement marker
			const el = viewer.renderer.domElement;
			const k = THREE.MathUtils.degToRad(viewer.getFOV()) / el.clientHeight;
			const view = viewer.scene.view;
			view.yaw += e.drag.lastDrag.x * k;
			view.pitch = THREE.MathUtils.clamp(view.pitch + e.drag.lastDrag.y * k, -1.5, 1.5);
		});
		this.addEventListener("mousewheel", (e) => {
			const fov = viewer.getFOV() * (e.delta > 0 ? 0.9 : 1 / 0.9);
			viewer.setFOV(THREE.MathUtils.clamp(fov, 20, 100));
		});
	}
	setScene() {}
	stop() {}
	update() {}
}
const panoControls = new PanoControls(viewer);

// Potree derives the near plane from point spacing, which can clip the pano sphere.
viewer.addEventListener("update", () => {
	if (mode !== "pano") return;
	viewer.scene.cameraP.near = 0.1;
	// the EDL renderer composites points after the scene pass and would cover the panorama
	if (viewer.useEDL) viewer.setEDLEnabled(false);
	applyBestTexture(); // zoom may call for another resolution level
});

// ---------------------------------------------------------------- pano mode
let mode = "cloud";
let current = null;
let loadToken = 0;
const loader = new THREE.TextureLoader();
const smallCache = new Map();

// Panorama resolution levels:
//   _s  2048 px  shown first, while the rest loads
//   _m  4096 px  normal view, with mipmaps (≈ screen resolution at usual zoom, so no aliasing)
//   full 8192 px only when zoomed in far enough to need it; no mipmaps — generating them for
//                a 8192×4096 texture stalls the GPU and costs ~170 MB
let medTex = null, fullTex = null, fullPending = false;
let shownPano = null; // panorama whose image is on the sphere (lags `current` during a jump)
const MED_PX_PER_DEG = 4096 / 360;
const wantFull = () => viewer.renderer.domElement.height / viewer.getFOV() > MED_PX_PER_DEG * 1.25;
const maxAniso = viewer.renderer.capabilities.getMaxAnisotropy();
function prepTexture(t, mip) {
	t.generateMipmaps = mip;
	t.minFilter = mip ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
	t.magFilter = THREE.LinearFilter;
	t.anisotropy = mip ? Math.min(8, maxAniso) : 1;
	return t;
}
const loadTex = (url, mip = false) =>
	new Promise((res, rej) => loader.load(url, (t) => res(prepTexture(t, mip)), undefined, rej));
function smallTex(p) {
	if (!smallCache.has(p.id)) {
		const pr = loadTex(`${BASE}/data/panos/${p.id}_s.jpg`);
		pr.catch(() => smallCache.delete(p.id)); // allow a retry later
		smallCache.set(p.id, pr);
	}
	return smallCache.get(p.id);
}

function releasePanoTextures() {
	if (medTex) medTex.dispose();
	if (fullTex) fullTex.dispose();
	medTex = fullTex = null;
	fullPending = false;
}

function loadFull(p, token) {
	fullPending = true;
	loadTex(`${BASE}/data/panos/${p.id}.jpg`, false)
		.then((t) => {
			if (token !== loadToken) { t.dispose(); return; }
			fullPending = false;
			fullTex = t;
			applyBestTexture();
		})
		.catch(() => { if (token === loadToken) fullPending = false; });
}

// pick the sharpest loaded level that suits the current zoom; start the full image when needed
function applyBestTexture() {
	if (mode !== "pano" || !current || !sphere.visible || shownPano !== current) return;
	if (wantFull() && !fullTex && !fullPending) loadFull(current, loadToken);
	const best = wantFull() && fullTex ? fullTex : (medTex || fullTex);
	if (best && sphereMat.map !== best) {
		sphereMat.map = best;
		sphereMat.needsUpdate = true;
		document.body.dataset.panoRes = best.image.width; // which level is shown (diagnostics)
	}
}

// a failed image load is either an expired session / revoked link (403) or a network problem
async function reportLoadFailure(p) {
	const r = await fetch(`${BASE}/data/panos/${p.id}_s.jpg`, { method: "HEAD" }).catch(() => null);
	if (r && (r.status === 403 || r.status === 401)) {
		const box = $("sessionLost");
		box.hidden = false;
	} else {
		hint("טעינת הפנורמה נכשלה. בדוק את החיבור ונסה שוב");
	}
}

function placeSphere(p) {
	sphere.position.set(...p.position);
	const [w, x, y, z] = p.quaternion;
	sphere.quaternion.set(x, y, z, w);
	sphere.updateMatrixWorld(true);
}

// panoramas reachable from the current one: line-of-sight links from prepare_viewer.py,
// or the three nearest when a panorama has none
function updateDiscs() {
	let ids = new Set(current.links || []);
	if (!ids.size) {
		const dist = (p) => Math.hypot(p.position[0] - current.position[0], p.position[1] - current.position[1]);
		ids = new Set(panos.filter((p) => p !== current && p.level === current.level)
			.sort((a, b) => dist(a) - dist(b)).slice(0, 3).map((p) => p.id));
	}
	for (const d of discs.children) d.visible = ids.has(d.userData.pano.id);
}

async function enterPano(p, { look = null, animate = true } = {}) {
	const token = ++loadToken;
	const view = viewer.scene.view;
	const wasPano = mode === "pano";
	mode = "pano";
	current = p;
	setModeButtons();
	viewer.setControls(panoControls);
	markers.visible = false;
	discs.visible = true;
	updateDiscs();

	const target = new THREE.Vector3(...p.position);
	const smallP = smallTex(p); // start loading at once
	const slow = setTimeout(() => hint("טוען פנורמה…"), 300);
	let small = null;

	if (wasPano && sphere.visible) {
		// pano → pano: keep the current image on screen until the next one is ready,
		// then fade through dark; the coarse point cloud is never shown in between
		small = await smallP.catch(() => null);
		if (token !== loadToken) { clearTimeout(slow); return; }
		if (small) {
			$("fade").classList.add("on");
			await new Promise((r) => setTimeout(r, 160));
		}
	} else {
		// cloud → pano: fly through the cloud to the position
		sphere.visible = false;
		if (animate && view.position.distanceTo(target) > 0.01) {
			const yaw = view.yaw, pitch0 = view.pitch;
			await new Promise((res) => {
				const from = view.position.clone();
				const t0 = performance.now(), dur = 900;
				const step = () => {
					const t = Math.min(1, (performance.now() - t0) / dur), s = t * t * (3 - 2 * t);
					view.position.lerpVectors(from, target, s);
					view.yaw = yaw; view.pitch = pitch0 * (1 - s);
					t < 1 ? requestAnimationFrame(step) : res();
				};
				step();
			});
		}
		small = await smallP.catch(() => null);
	}
	clearTimeout(slow);
	if (token !== loadToken) return;
	if ($("hint").textContent === "טוען פנורמה…") hint("");
	if (!small) { $("fade").classList.remove("on"); reportLoadFailure(p); return; }

	view.position.copy(target);
	if (look) { view.yaw = look.yaw; view.pitch = look.pitch; }
	if (!wasPano && !look) view.pitch = 0;
	placeSphere(p);
	shownPano = p;
	releasePanoTextures(); // only the current panorama's large textures stay on the GPU
	sphereMat.map = small;
	sphereMat.needsUpdate = true;
	sphere.visible = true;
	requestAnimationFrame(() => $("fade").classList.remove("on"));
	drawMapState();
	saveHashSoon();

	// then the normal-view level; projects built before it existed fall back to the full image
	const med = await loadTex(`${BASE}/data/panos/${p.id}_m.jpg`, true).catch(() => null);
	if (token !== loadToken) { med && med.dispose(); return; }
	if (med) medTex = med;
	else if (!fullPending && !fullTex) loadFull(p, token);
	applyBestTexture();
}

function enterCloud() {
	if (mode === "cloud") return;
	loadToken++;
	mode = "cloud";
	sphere.visible = false;
	discs.visible = false;
	markers.visible = true;
	setModeButtons();
	const view = viewer.scene.view;
	const dir = view.direction.clone();
	const here = view.position.clone();
	const pos = here.clone().sub(dir.clone().setZ(0).normalize().multiplyScalar(6)).add(new THREE.Vector3(0, 0, 5));
	viewer.setControls(viewer.orbitControls);
	view.setView(pos.toArray(), here.toArray(), 700);
	drawMapState();
	saveHashSoon();
}

function setModeButtons() {
	$("btnPano").classList.toggle("active", mode === "pano");
	$("btnCloud").classList.toggle("active", mode === "cloud");
	$("btnCeiling").hidden = mode !== "cloud";
	applyCeiling();
}

// "dollhouse": in cloud mode the ceiling cloud (split off by prepare_viewer.py) is hidden.
// In pano mode it stays visible so measurements can snap to the ceiling.
let ceilingHidden = true;
function applyCeiling() {
	if (ceiling) ceiling.visible = !(mode === "cloud" && ceilingHidden);
	$("btnCeiling").classList.toggle("active", !ceilingHidden);
}

function nearestPano(x, y, z = null) {
	let best = null, bd = Infinity;
	for (const p of panos) {
		const dz = z === null ? 0 : Math.max(0, Math.abs(p.floor - (z - 0.0)) - 3) * 10;
		const d = Math.hypot(p.position[0] - x, p.position[1] - y) + dz;
		if (d < bd) { bd = d; best = p; }
	}
	return best;
}

// ---------------------------------------------------------------- clicks on the 3D view
const dom = viewer.renderer.domElement;
const raycaster = new THREE.Raycaster();
let downAt = null;
let tool = null; // null | "measure" | "poi"

function canvasMouse(e) {
	const r = dom.getBoundingClientRect();
	return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height };
}
function hitObjects(e, group) {
	const m = canvasMouse(e);
	raycaster.setFromCamera(new THREE.Vector2((m.x / m.w) * 2 - 1, -(m.y / m.h) * 2 + 1), viewer.scene.getActiveCamera());
	return raycaster.intersectObjects(group.children.filter((o) => o.visible));
}
function pickCloud(e) {
	const m = canvasMouse(e);
	const I = Potree.Utils.getMousePointCloudIntersection(
		new THREE.Vector2(m.x, m.y), viewer.scene.getActiveCamera(), viewer, viewer.scene.pointclouds);
	return I ? I.location : null;
}

dom.addEventListener("pointerdown", (e) => { downAt = { x: e.clientX, y: e.clientY }; });
dom.addEventListener("pointerup", (e) => {
	if (!downAt || e.button !== 0) return;
	const moved = Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y);
	downAt = null;
	if (moved > 5) return;
	if (tool === "poi") { addPoiAt(e); return; }
	if (tool === "measure") return;
	const group = mode === "pano" ? discs : markers;
	const hit = hitObjects(e, group)[0];
	if (hit) enterPano(hit.object.userData.pano);
});
dom.addEventListener("dblclick", (e) => {
	if (tool || mode !== "pano") return;
	const loc = pickCloud(e);
	if (!loc) return;
	const p = nearestPano(loc.x, loc.y, loc.z);
	if (p && p !== current) enterPano(p);
});
dom.addEventListener("pointermove", (e) => {
	if (e.buttons) return;
	const group = mode === "pano" ? discs : markers;
	const hot = hitObjects(e, group)[0];
	for (const o of group.children) o.material = mode === "pano" ? discMat : markerMat;
	if (hot) hot.object.material = mode === "pano" ? discHot : markerHot;
	dom.style.cursor = hot ? "pointer" : "";
});

// ---------------------------------------------------------------- measurements
const MEASURES = {
	distance: { showDistances: true, showArea: false, closed: false, name: "Distance" },
	height: { showDistances: false, showHeight: true, showArea: false, closed: false, maxMarkers: 2, name: "Height" },
	area: { showDistances: true, showArea: true, closed: true, name: "Area" },
	point: { showDistances: false, showAngles: false, showCoordinates: true, showArea: false, closed: true, maxMarkers: 1, name: "Point" },
};
const HINTS = {
	distance: "לחיצה על נקודות למדידה · לחיצה ימנית לסיום",
	height: "שתי לחיצות: נקודה עליונה ותחתונה",
	area: "לחיצה על פינות השטח · לחיצה ימנית לסיום",
	point: "לחיצה על נקודה להצגת הקואורדינטות שלה",
	poi: "לחיצה על המקום של נקודת העניין · Esc לביטול",
};
function hint(text) { const h = $("hint"); h.textContent = text || ""; h.style.display = text ? "block" : "none"; }

let activeMeasure = null;
function endTool() {
	tool = null;
	activeMeasure = null;
	hint("");
	document.querySelectorAll("[data-measure]").forEach((b) => b.classList.remove("active"));
	$("btnAddPoi").classList.remove("active");
}
document.querySelectorAll("[data-measure]").forEach((btn) => {
	btn.addEventListener("click", () => {
		viewer.dispatchEvent({ type: "cancel_insertions" });
		endTool();
		const kind = btn.dataset.measure;
		tool = "measure";
		btn.classList.add("active");
		hint(HINTS[kind]);
		activeMeasure = viewer.measuringTool.startInsertion({ ...MEASURES[kind] });
		activeMeasure.userData = { max: MEASURES[kind].maxMarkers || Infinity };
	});
});
// finish detection mirrors Potree: right click, or the marker limit reached
dom.addEventListener("mouseup", (e) => {
	if (tool !== "measure" || !activeMeasure) return;
	const m = activeMeasure;
	setTimeout(() => {
		if (e.button === 2 || m.points.length >= m.userData.max) endTool();
	}, 0);
});
$("btnClear").addEventListener("click", () => {
	viewer.dispatchEvent({ type: "cancel_insertions" });
	endTool();
	viewer.scene.removeAllMeasurements();
});
window.addEventListener("keydown", (e) => {
	if (e.key === "Escape") { viewer.dispatchEvent({ type: "cancel_insertions" }); endTool(); }
});

// ---------------------------------------------------------------- points of interest
const annotations = new Map();
function addAnnotation(poi) {
	const a = new Potree.Annotation({ position: poi.position, title: poi.title, description: poi.description });
	viewer.scene.annotations.add(a);
	annotations.set(poi.id, a);
}
function renderPoiList() {
	const ul = $("poiList");
	ul.innerHTML = "";
	if (!pois.length) {
		const li = document.createElement("li");
		li.className = "empty";
		li.textContent = "אין עדיין נקודות עניין";
		ul.append(li);
	}
	for (const poi of pois) {
		const li = document.createElement("li");
		const body = document.createElement("div");
		body.className = "grow";
		const t = document.createElement("div"); t.className = "t"; t.textContent = poi.title;
		const d = document.createElement("div"); d.className = "d"; d.textContent = poi.description;
		body.append(t, d);
		const del = document.createElement("button");
		del.textContent = "🗑"; del.title = "מחיקה";
		del.addEventListener("click", async (ev) => {
			ev.stopPropagation();
			if (!confirm(`למחוק את "${poi.title}"?`)) return;
			await fetch(api(`/pois/${poi.id}`), { method: "DELETE" });
			const a = annotations.get(poi.id);
			if (a) viewer.scene.annotations.remove(a);
			annotations.delete(poi.id);
			pois.splice(pois.indexOf(poi), 1);
			renderPoiList(); drawMapState();
		});
		li.append(body);
		if (IS_ADMIN) li.append(del);
		li.addEventListener("click", () => goToPoint(new THREE.Vector3(...poi.position)));
		ul.append(li);
	}
}
function goToPoint(v) {
	if (mode === "pano") {
		const p = nearestPano(v.x, v.y, v.z);
		const d = v.clone().sub(new THREE.Vector3(...p.position));
		const look = { yaw: Math.atan2(-d.x, d.y), pitch: Math.asin(d.z / d.length()) };
		if (p === current) { viewer.scene.view.yaw = look.yaw; viewer.scene.view.pitch = look.pitch; }
		else enterPano(p, { look });
	} else {
		const pos = v.clone().add(new THREE.Vector3(-4, -4, 4));
		viewer.scene.view.setView(pos.toArray(), v.toArray(), 700);
	}
}

$("btnAddPoi").addEventListener("click", () => {
	viewer.dispatchEvent({ type: "cancel_insertions" });
	endTool();
	tool = "poi";
	$("btnAddPoi").classList.add("active");
	hint(HINTS.poi);
});
async function addPoiAt(e) {
	const loc = pickCloud(e);
	if (!loc) { hint("לא נמצאה נקודה בענן במקום הזה. נסה שוב"); return; }
	endTool();
	const dlg = $("poiDialog");
	$("poiTitle").value = ""; $("poiDesc").value = "";
	dlg.showModal();
	dlg.onclose = async () => {
		if (dlg.returnValue !== "ok") return;
		const r = await fetch(api("/pois"), {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: $("poiTitle").value, description: $("poiDesc").value, position: loc.toArray() }),
		});
		if (!r.ok) { alert("השמירה נכשלה"); return; }
		const poi = await r.json();
		pois.push(poi); addAnnotation(poi); renderPoiList(); drawMapState();
	};
}
$("btnPoiList").addEventListener("click", () => { $("poiPanel").hidden = !$("poiPanel").hidden; });
$("btnPoiClose").addEventListener("click", () => { $("poiPanel").hidden = true; });
pois.forEach(addAnnotation);
renderPoiList();

// ---------------------------------------------------------------- map
const svgNS = "http://www.w3.org/2000/svg";
const [mx0, , , my1] = map.bounds;
const toMap = (x, y) => [(x - mx0) / map.pixel, (my1 - y) / map.pixel];
let level = 0;
const svg = $("mapSvg");
svg.setAttribute("viewBox", `0 0 ${map.width} ${map.height}`);
for (const l of map.levels) {
	const o = document.createElement("option");
	o.value = l.level; o.textContent = `קומה ${l.level + 1}`;
	$("levelSel").append(o);
}
$("levelSel").hidden = map.levels.length < 2;
$("levelSel").addEventListener("change", (e) => { level = +e.target.value; drawMap(); applyCeiling(); });

const panoDots = new Map();
let coneEl = null, poiLayer = null;
function drawMap() {
	$("mapImg").src = `${BASE}/data/${map.levels[level].image}`;
	svg.innerHTML = "";
	panoDots.clear();
	poiLayer = document.createElementNS(svgNS, "g");
	coneEl = document.createElementNS(svgNS, "path");
	coneEl.setAttribute("class", "cone");
	svg.append(coneEl);
	for (const p of panos.filter((p) => p.level === level)) {
		const c = document.createElementNS(svgNS, "circle");
		const [cx, cy] = toMap(p.position[0], p.position[1]);
		c.setAttribute("cx", cx); c.setAttribute("cy", cy);
		c.setAttribute("class", "pano");
		const title = document.createElementNS(svgNS, "title");
		title.textContent = `פנורמה ${p.id}`;
		c.append(title);
		c.addEventListener("click", () => enterPano(p));
		svg.append(c);
		panoDots.set(p.id, c);
	}
	svg.append(poiLayer);
	drawMapState();
}
function mapScale() { return map.width / Math.max(1, $("mapBox").clientWidth); }
function drawMapState() {
	if (!coneEl) return;
	const s = mapScale();
	for (const [id, c] of panoDots) {
		c.setAttribute("r", 5 * s);
		c.classList.toggle("current", mode === "pano" && current && current.id === id);
	}
	poiLayer.innerHTML = "";
	for (const poi of pois) {
		const [x, y] = toMap(poi.position[0], poi.position[1]);
		const r = document.createElementNS(svgNS, "rect");
		r.setAttribute("x", x - 4 * s); r.setAttribute("y", y - 4 * s);
		r.setAttribute("width", 8 * s); r.setAttribute("height", 8 * s);
		r.setAttribute("transform", `rotate(45 ${x} ${y})`);
		r.setAttribute("class", "poi");
		poiLayer.append(r);
	}
	drawCone();
}
let lastCone = "";
function drawCone() {
	if (!coneEl) return;
	const v = viewer.scene.view;
	const [x, y] = toMap(v.position.x, v.position.y);
	const s = mapScale();
	const dir = v.direction;
	const a = Math.atan2(-dir.y, dir.x); // screen angle (y down)
	const half = THREE.MathUtils.degToRad(viewer.getFOV() * (dom.clientWidth / dom.clientHeight) / 2);
	const R = 34 * s;
	const key = `${x.toFixed(1)},${y.toFixed(1)},${a.toFixed(3)},${half.toFixed(3)},${s}`;
	if (key === lastCone) return;
	lastCone = key;
	const p1 = [x + R * Math.cos(a - half), y + R * Math.sin(a - half)];
	const p2 = [x + R * Math.cos(a + half), y + R * Math.sin(a + half)];
	coneEl.setAttribute("d", `M${x},${y} L${p1} A${R},${R} 0 0 1 ${p2} Z`);
}
viewer.addEventListener("update", drawCone);
$("btnMapSize").addEventListener("click", () => { $("mapPanel").classList.toggle("big"); requestAnimationFrame(drawMapState); });
window.addEventListener("resize", drawMapState);
$("mapImg").addEventListener("load", drawMapState);

// ---------------------------------------------------------------- toolbar, share link, start
$("btnPano").addEventListener("click", () => {
	if (mode === "pano") return;
	const v = viewer.scene.view;
	const pivot = v.getPivot();
	enterPano(nearestPano(pivot.x, pivot.y, pivot.z));
});
$("btnCloud").addEventListener("click", enterCloud);
$("btnCeiling").addEventListener("click", () => { ceilingHidden = !ceilingHidden; applyCeiling(); });
$("btnTools").addEventListener("click", () => viewer.toggleSidebar());

function stateHash() {
	const v = viewer.scene.view;
	const f = (n) => n.toFixed(3);
	if (mode === "pano" && current) return `#pano=${current.id}&yaw=${f(v.yaw)}&pitch=${f(v.pitch)}&fov=${Math.round(viewer.getFOV())}`;
	const t = v.getPivot();
	return `#cam=${[v.position.x, v.position.y, v.position.z].map(f)}&target=${[t.x, t.y, t.z].map(f)}`;
}
let hashTimer = null;
function saveHashSoon() {
	clearTimeout(hashTimer);
	hashTimer = setTimeout(() => history.replaceState(null, "", stateHash()), 400);
}
setInterval(() => {
	const s = stateHash();
	if (s !== location.hash) history.replaceState(null, "", s);
}, 1000);
$("btnShare").addEventListener("click", async () => {
	history.replaceState(null, "", stateHash());
	try { await navigator.clipboard.writeText(location.href); hint("הקישור הועתק"); }
	catch { prompt("קישור למבט הנוכחי:", location.href); }
	setTimeout(() => { if ($("hint").textContent === "הקישור הועתק") hint(""); }, 1800);
});

drawMap();
$("loading").remove();

const h = new URLSearchParams(location.hash.slice(1));
if (h.get("pano") && panoById.has(h.get("pano"))) {
	const fov = parseFloat(h.get("fov"));
	if (fov) viewer.setFOV(fov);
	enterPano(panoById.get(h.get("pano")), {
		look: { yaw: parseFloat(h.get("yaw")) || 0, pitch: parseFloat(h.get("pitch")) || 0 }, animate: false,
	});
} else if (h.get("cam") && h.get("target")) {
	viewer.setControls(viewer.orbitControls);
	viewer.scene.view.setView(h.get("cam").split(",").map(Number), h.get("target").split(",").map(Number));
	setModeButtons();
} else {
	enterPano(panos[0], { animate: false });
}
