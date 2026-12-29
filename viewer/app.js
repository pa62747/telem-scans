import * as THREE from "/potree/libs/three.js/build/three.module.js";
import { GLTFLoader } from "/potree/libs/three.js/loaders/GLTFLoader.js";

const PROJECT = decodeURIComponent(location.pathname.split("/")[2]);
const BASE = `/projects/${encodeURIComponent(PROJECT)}`;
const api = (p) => `/api/${encodeURIComponent(PROJECT)}${p}`;

const $ = (id) => document.getElementById(id);
const getJSON = async (url) => {
	const r = await fetch(url);
	if (!r.ok) throw new Error(`${url}: ${r.status}`);
	return r.json();
};

// opening picture while the scan loads (made by make_views.py; older projects have none)
{
	const img = $("coverImg");
	img.onload = () => { img.hidden = false; };
	img.src = `${BASE}/data/cover.webp`;
}

// ---------------------------------------------------------------- viewer
const viewer = new Potree.Viewer($("potree_render_area"));
window.viewer = viewer;
viewer.setEDLEnabled(false);
viewer.setFOV(70);
viewer.setPointBudget(3_000_000);
viewer.setBackground("none"); // transparent: the page's light backdrop shows through
viewer.loadGUI(() => viewer.setLanguage("en"));

const [me, meta, panos, map, pois, savedViews, autoViews, meshInfo] = await Promise.all([
	getJSON("/api/me"),
	getJSON(`${BASE}/project.json`),
	getJSON(`${BASE}/data/panos.json`),
	getJSON(`${BASE}/data/map.json`),
	getJSON(api("/pois")),
	getJSON(api("/views")).catch(() => []),
	getJSON(`${BASE}/data/views_auto.json`).catch(() => []),
	getJSON(`${BASE}/data/mesh.json`).catch(() => null), // optional: tools/make_mesh.py
]);
$("projTitle").textContent = meta.title || PROJECT;
const IS_ADMIN = me.role === "admin";
$("btnAddPoi").hidden = !IS_ADMIN; // clients are read-only (the server enforces it too)
$("mSaveView").hidden = !IS_ADMIN;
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

// ---------------------------------------------------------------- mesh model (optional)
// Built by tools/make_mesh.py: mesh_body.glb + mesh_top.glb (ceiling), loaded on first use.
let showMesh = false;
const meshParts = { body: null, top: null };
const meshLoads = {};
// one part of the model; the ceiling part is fetched only when the ceiling is shown
function loadMeshPart(part) {
	if (!meshLoads[part]) {
		meshLoads[part] = new Promise((resolve) => {
			const info = meshInfo && meshInfo.parts[part];
			if (!info || !info.triangles) return resolve(null);
			new GLTFLoader().load(`${BASE}/data/${info.file}`, (g) => {
				g.scene.traverse((o) => { // textured model (texture_mesh.py): show the photos as stored, like the panoramas
					const map = o.isMesh && o.material && o.material.map;
					if (!map) return;
					map.encoding = THREE.LinearEncoding;
					map.anisotropy = viewer.renderer.capabilities.getMaxAnisotropy();
					map.needsUpdate = true;
					o.material.needsUpdate = true;
				});
				g.scene.visible = false;
				scene.add(g.scene);
				meshParts[part] = g.scene;
				resolve(g.scene);
				applyMesh();
			}, undefined, () => { delete meshLoads[part]; resolve(null); }); // allow another try
		});
	}
	return meshLoads[part];
}
const loadMesh = () => loadMeshPart("body").then((b) => !!b);
// the model replaces the cloud in cloud mode; sections and measurements work on the cloud
function applyMesh() {
	const on = showMesh && mode === "cloud" && !sec.on && !!meshParts.body;
	cloud.visible = !on;
	if (on && ceiling) ceiling.visible = false;
	if (meshParts.body) meshParts.body.visible = on;
	if (on && !ceilingHidden && !meshParts.top) loadMeshPart("top");
	if (meshParts.top) meshParts.top.visible = on && !ceilingHidden;
}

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
	if (sec.on) closeSection(); // a slice would also clip what measurements can snap to
	const token = ++loadToken;
	const view = viewer.scene.view;
	const wasPano = mode === "pano";
	mode = "pano";
	navMode = "walk";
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
	if (!arrivingTitle) { currentViewId = null; markCurrentCard(); }
	showWhere(arrivingTitle || `נקודת צילום ${panos.indexOf(p) + 1} מתוך ${panos.length}`);
	arrivingTitle = null;
	drawMapState();
	saveHashSoon();

	// then the normal-view level; projects built before it existed fall back to the full image
	const med = await loadTex(`${BASE}/data/panos/${p.id}_m.jpg`, true).catch(() => null);
	if (token !== loadToken) { med && med.dispose(); return; }
	if (med) medTex = med;
	else if (!fullPending && !fullTex) loadFull(p, token);
	applyBestTexture();
}

// leave the panorama for the point cloud; place = step back and up from where we stood
function enterCloud(animate = true, place = true) {
	if (mode === "cloud") return;
	loadToken++;
	mode = "cloud";
	if (navMode === "walk") navMode = "rotate";
	sphere.visible = false;
	discs.visible = false;
	markers.visible = !sec.on;
	applyNavControls();
	setModeButtons();
	currentViewId = null;
	markCurrentCard();
	showWhere("ענן נקודות"); // callers that go to a named view set their own title afterwards
	if (place) {
		const view = viewer.scene.view;
		const dir = view.direction.clone();
		const here = view.position.clone();
		const pos = here.clone().sub(dir.clone().setZ(0).normalize().multiplyScalar(6)).add(new THREE.Vector3(0, 0, 5));
		view.setView(pos.toArray(), here.toArray(), animate ? 700 : 0);
	}
	drawMapState();
	saveHashSoon();
}

// ---------------------------------------------------------------- movement modes (bottom bar)
// walk = panoramas at eye level; rotate / pan / fly = the point cloud
let navMode = "walk";
class PanControls extends Potree.EventDispatcher {
	constructor(viewer) {
		super();
		this.viewer = viewer;
		this.sceneControls = new THREE.Scene();
		this.enabled = false;
		this.addEventListener("drag", (e) => {
			if (e.drag.object !== null) return; // dragging a measurement marker
			const view = viewer.scene.view;
			const k = (2 * view.radius * Math.tan(THREE.MathUtils.degToRad(viewer.getFOV()) / 2)) / dom.clientHeight;
			view.pan(-e.drag.lastDrag.x * k, e.drag.lastDrag.y * k);
		});
		this.addEventListener("mousewheel", (e) => zoomStep(e.delta > 0 ? 1 : -1, 0.88, 0));
	}
	setScene() {}
	stop() {}
	update() {}
}
const panControls = new PanControls(viewer);

function applyNavControls() {
	if (mode !== "cloud" || (sec.on && sec.ortho)) return;
	if (navMode === "pan") viewer.setControls(panControls);
	else if (navMode === "fly") {
		viewer.setControls(viewer.fpControls);
		viewer.fpControls.lockElevation = false;
		viewer.setMoveSpeed(2.5); // metres per second, inside a building
	} else viewer.setControls(viewer.orbitControls);
}
function setNav(m) {
	endTour();
	if (m === "walk") {
		if (mode === "pano") return;
		const piv = viewer.scene.view.getPivot();
		enterPano(nearestPano(piv.x, piv.y, piv.z));
		return;
	}
	if (sec.on && sec.ortho) { // leave the 2D section view, keep the slice
		sec.ortho = false;
		viewer.setCameraMode(Potree.CameraMode.PERSPECTIVE);
		syncSectionUI();
	}
	navMode = m;
	if (mode === "pano") enterCloud();
	else applyNavControls();
	setModeButtons();
}
document.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => setNav(b.dataset.nav)));

// panoramas / point cloud / model
async function setKind(kind) {
	if (kind === "pano") return setNav("walk");
	endTour();
	if (kind === "mesh" && !meshParts.body) {
		hint("טוען את המודל…");
		const ok = await loadMesh();
		hint(ok ? "" : "טעינת המודל נכשלה");
		if (!ok) { setTimeout(() => hint(""), 2500); return; }
	}
	showMesh = kind === "mesh";
	if (mode === "pano") setNav("rotate");
	else setModeButtons();
	showWhere(showMesh ? "מודל תלת־ממדי" : "ענן נקודות");
}
$("btnPano").addEventListener("click", () => setKind("pano"));
$("btnCloud").addEventListener("click", () => setKind("cloud"));
$("btnMesh").addEventListener("click", () => setKind("mesh"));
$("btnMesh").hidden = !meshInfo;

function setModeButtons() {
	$("btnPano").classList.toggle("active", mode === "pano");
	$("btnCloud").classList.toggle("active", mode === "cloud" && !(showMesh && !sec.on));
	$("btnMesh").classList.toggle("active", mode === "cloud" && showMesh && !sec.on);
	const active = mode !== "cloud" || (sec.on && sec.ortho) ? null : navMode;
	document.querySelectorAll("[data-nav]").forEach((b) => b.classList.toggle("active", b.dataset.nav === active));
	$("btnCeiling").disabled = mode !== "cloud" || sec.on;
	$("mTurn").querySelector("span").textContent = mode === "pano" ? "הסתובבות לאחור" : "מבט מהצד השני";
	applyCeiling();
}

// "dollhouse": in cloud mode the ceiling cloud (split off by prepare_viewer.py) is hidden.
// In pano mode it stays visible so measurements can snap to the ceiling; a section shows it too.
let ceilingHidden = true;
function applyCeiling() {
	if (ceiling) ceiling.visible = sec.on || !(mode === "cloud" && ceilingHidden);
	applyMesh();
	$("btnCeiling").classList.toggle("on", !ceilingHidden);
}

// zoom buttons and wheel: dir +1 = closer. In a panorama the field of view narrows.
function zoomStep(dir, factor = 0.75, duration = 250) {
	const f = dir > 0 ? factor : 1 / factor;
	if (mode === "pano") { viewer.setFOV(THREE.MathUtils.clamp(viewer.getFOV() * f, 20, 100)); return; }
	const view = viewer.scene.view;
	if (viewer.scene.cameraMode === Potree.CameraMode.ORTHOGRAPHIC) { view.radius = THREE.MathUtils.clamp(view.radius * f, 0.3, 500); return; }
	if (viewer.getControls() === viewer.fpControls) { view.position.addScaledVector(view.direction, dir * 1.5); return; }
	const pivot = view.getPivot();
	const r = THREE.MathUtils.clamp(view.radius * f, 0.5, 2000);
	const pos = pivot.clone().addScaledVector(view.direction, -r);
	view.setView(pos.toArray(), pivot.toArray(), duration);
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
// measuring and placing points pick on the point cloud, so the model gives way to it
function leaveMeshForTool() {
	if (!showMesh || mode !== "cloud") return;
	showMesh = false;
	setModeButtons();
	showWhere("ענן נקודות");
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

dom.addEventListener("pointerdown", (e) => {
	downAt = { x: e.clientX, y: e.clientY };
	if (tour.on) endTour(); // touching the model takes over from the tour, right here
	closePopups();
});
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
const lastMouse = { x: 0, y: 0 }; // for zooming toward the cursor in the section view
dom.addEventListener("pointermove", (e) => {
	const m = canvasMouse(e);
	lastMouse.x = m.x; lastMouse.y = m.y;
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
	$("btnMeasure").classList.remove("active");
}
document.querySelectorAll("[data-measure]").forEach((btn) => {
	btn.addEventListener("click", () => {
		viewer.dispatchEvent({ type: "cancel_insertions" });
		endTool();
		endTour();
		const kind = btn.dataset.measure;
		leaveMeshForTool();
		tool = "measure";
		btn.classList.add("active");
		$("btnMeasure").classList.add("active");
		$("measureMenu").hidden = true;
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
	$("measureMenu").hidden = true;
});
window.addEventListener("keydown", (e) => {
	if (e.key === "Escape") { viewer.dispatchEvent({ type: "cancel_insertions" }); endTool(); endTour(); closePopups(); }
});

// the measurement menu opens beside its button on the rail
$("btnMeasure").addEventListener("click", (e) => {
	e.stopPropagation();
	const menu = $("measureMenu"), open = menu.hidden;
	closePopups();
	if (tool === "measure") { viewer.dispatchEvent({ type: "cancel_insertions" }); endTool(); }
	if (!open) return;
	const r = $("btnMeasure").getBoundingClientRect();
	menu.hidden = false;
	menu.style.top = `${Math.max(70, r.top + r.height / 2 - menu.offsetHeight / 2)}px`;
});
function closePopups() {
	$("measureMenu").hidden = true;
	$("menu").hidden = true;
	$("btnMore").setAttribute("aria-expanded", "false");
}
document.addEventListener("click", (e) => {
	if (!e.target.closest("#menu, #btnMore, #measureMenu, #btnMeasure")) closePopups();
});

// ---------------------------------------------------------------- distance breakdown
// For distance and height measurements: slope distance, horizontal distance, height
// difference and grade per segment, in a table and as dashed legs in the 3D view.
const legs = new THREE.Group();
scene.add(legs);
const legMat = (color) => new THREE.LineDashedMaterial({ color, dashSize: 0.05, gapSize: 0.035, depthTest: false, transparent: true });
const legH = legMat(0x4dabf7), legV = legMat(0x69db7c);
function addLeg(a, b, mat) {
	const g = new THREE.BufferGeometry().setFromPoints([a, b]);
	const l = new THREE.Line(g, mat);
	l.computeLineDistances();
	l.renderOrder = 30;
	l.frustumCulled = false;
	legs.add(l);
}
function breakdown(a, b) {
	const dz = b.z - a.z, h = Math.hypot(b.x - a.x, b.y - a.y);
	return { slope: a.distanceTo(b), h, dz };
}
const num = (v) => v.toFixed(3);
const signed = (v) => (v > 0.0005 ? "+" : v < -0.0005 ? "−" : "") + Math.abs(v).toFixed(3);
function grade(h, dz) {
	if (h < 0.001) return "אנכי";
	return `${signed((dz / h) * 100).replace(/(\.\d)\d\d$/, "$1")}% · ${Math.abs(THREE.MathUtils.radToDeg(Math.atan2(dz, h))).toFixed(1)}°`;
}
function cell(tr, text, cls = "n") {
	const td = document.createElement("td");
	td.className = cls;
	td.textContent = text;
	tr.append(td);
}
let measureSig = "", measureCount = 0, measureInfoClosed = false;
function updateMeasureInfo() {
	const ms = viewer.scene.measurements.filter((m) => (m.name === "Distance" || m.name === "Height") && m.points.length >= 2);
	const sig = ms.map((m) => m.points.map((p) => p.position.toArray().map(num).join(",")).join(";")).join("|");
	if (sig === measureSig) return;
	if (ms.length > measureCount) measureInfoClosed = false; // a new measurement shows the panel again
	measureCount = ms.length;
	measureSig = sig;
	while (legs.children.length) { const l = legs.children[0]; l.geometry.dispose(); legs.remove(l); }
	const rows = $("measureRows");
	rows.innerHTML = "";
	$("measureInfo").hidden = !ms.length || measureInfoClosed;
	let nDist = 0, nHeight = 0;
	for (const m of ms) {
		const pts = m.points.map((p) => p.position);
		const isHeight = m.name === "Height";
		const head = document.createElement("tr");
		head.className = "title";
		cell(head, isHeight ? `גובה ${++nHeight}` : `מרחק ${++nDist}`, "");
		head.firstChild.colSpan = 5;
		rows.append(head);
		let sum = { slope: 0, h: 0 };
		for (let k = 1; k < pts.length; k++) {
			const a = pts[k - 1], b = pts[k], r = breakdown(a, b);
			sum.slope += r.slope; sum.h += r.h;
			const tr = document.createElement("tr");
			cell(tr, pts.length > 2 ? `קטע ${k}` : "", "");
			cell(tr, num(r.slope));
			cell(tr, num(r.h), "n h");
			cell(tr, signed(r.dz), "n v");
			cell(tr, grade(r.h, r.dz));
			rows.append(tr);
			// right-angle legs: horizontal at the lower point's height, then straight up
			const [lo, hi] = a.z <= b.z ? [a, b] : [b, a];
			const corner = new THREE.Vector3(hi.x, hi.y, lo.z);
			if (r.h > 0.01) addLeg(lo, corner, legH);
			if (Math.abs(r.dz) > 0.01) addLeg(corner, hi, legV);
		}
		if (pts.length > 2) {
			const tr = document.createElement("tr");
			tr.className = "total";
			cell(tr, "סה״כ", "");
			cell(tr, num(sum.slope));
			cell(tr, num(sum.h), "n h");
			cell(tr, signed(pts[pts.length - 1].z - pts[0].z), "n v");
			cell(tr, "");
			rows.append(tr);
		}
	}
}
viewer.addEventListener("update", updateMeasureInfo);
$("btnMeasureInfoClose").addEventListener("click", () => { measureInfoClosed = true; $("measureInfo").hidden = true; });

// ---------------------------------------------------------------- section (sweeping slice)
// A thin box that only lets the points inside it through (Potree clip box, SHOW_INSIDE),
// swept with a slider: horizontal = plan cut at a height, vertical = cut along a line.
const sec = {
	on: false, kind: "h",
	z: 0,                       // horizontal: height of the cut (absolute Z)
	p: new THREE.Vector2(),     // vertical: a point on the cut line
	az: 90, azSet: false,       // vertical: viewing direction, degrees clockwise from map-up (+Y)
	thick: 0.1, rest: false, ortho: true,
	vol: null, bounds: null, wallAz: null,
};
const clamp = THREE.MathUtils.clamp;
const secNormal = () => {
	const a = THREE.MathUtils.degToRad(sec.az);
	return new THREE.Vector2(Math.sin(a), Math.cos(a)); // the viewing direction, across the cut
};
const secRight = (n) => new THREE.Vector2(n.y, -n.x); // along the cut, screen-right when looking along n
function xyCorners() {
	const b = sec.bounds;
	return [[b.min.x, b.min.y], [b.max.x, b.min.y], [b.min.x, b.max.y], [b.max.x, b.max.y]];
}
function spanAlong(v) {
	const s = xyCorners().map(([x, y]) => v.x * x + v.y * y);
	return [Math.min(...s), Math.max(...s)];
}

// tight bounds of the actual points (the octree's own box is a padded cube)
async function loadBounds() {
	if (sec.bounds) return;
	const b = new THREE.Box3();
	for (const dir of ["cloud", "cloud_top"]) {
		const m = await getJSON(`${BASE}/${dir}/metadata.json`).catch(() => null);
		const pos = m && m.attributes && m.attributes.find((a) => a.name === "position");
		if (pos && pos.min && pos.max) b.union(new THREE.Box3(new THREE.Vector3(...pos.min), new THREE.Vector3(...pos.max)));
	}
	sec.bounds = b.isEmpty() ? cloud.getBoundingBoxWorld() : b;
}

// main wall direction from the plan map: the angle whose projections of the wall pixels give
// the sharpest peaks (walls of one family line up). Returns the azimuth of a wall normal.
async function wallAzimuth() {
	if (sec.wallAz !== null) return sec.wallAz;
	sec.wallAz = 90;
	try {
		const img = new Image();
		img.src = `${BASE}/data/${map.levels[level].image}`;
		await img.decode();
		const w = img.naturalWidth, h = img.naturalHeight;
		const c = document.createElement("canvas");
		c.width = w; c.height = h;
		const g = c.getContext("2d");
		g.drawImage(img, 0, 0);
		const d = g.getImageData(0, 0, w, h).data;
		const xs = [], ys = [];
		for (let i = 0, k = 0; i < w * h; i++, k += 4) {
			if (d[k + 3] > 0 && d[k] < 150) { xs.push(i % w); ys.push(-Math.floor(i / w)); } // wall pixels
		}
		const stride = Math.max(1, Math.floor(xs.length / 60000));
		let best = 0, bestScore = -1;
		for (let s = 0; s < 180; s++) {
			let score = 0;
			for (const a of [s * 0.5, s * 0.5 + 90]) {
				const r = THREE.MathUtils.degToRad(a), cx = Math.cos(r), cy = Math.sin(r);
				const hist = new Map();
				for (let i = 0; i < xs.length; i += stride) {
					const bin = Math.floor(xs[i] * cx + ys[i] * cy);
					hist.set(bin, (hist.get(bin) || 0) + 1);
				}
				for (const v of hist.values()) score += v * v;
			}
			if (score > bestScore) { bestScore = score; best = s * 0.5; }
		}
		sec.wallAz = 90 - best; // map angle (from +X, counter-clockwise) to azimuth
	} catch { /* keep the default */ }
	return sec.wallAz;
}
// the wall-aligned direction (every 90°) closest to the given azimuth
function snapToWalls(az) {
	const base = sec.wallAz ?? 90;
	const k = Math.round((az - base) / 90);
	return (((base + k * 90) % 360) + 360) % 360;
}

function updateSection() {
	const b = sec.bounds, v = sec.vol, pad = 1;
	const c = b.getCenter(new THREE.Vector3()), size = b.getSize(new THREE.Vector3());
	if (sec.kind === "h") {
		let z0 = sec.z - sec.thick / 2, z1 = sec.z + sec.thick / 2;
		if (sec.rest) { z0 = b.min.z - pad; z1 = sec.z; }
		v.rotation.set(0, 0, 0);
		v.position.set(c.x, c.y, (z0 + z1) / 2);
		v.scale.set(size.x + 2 * pad, size.y + 2 * pad, Math.max(0.005, z1 - z0));
	} else {
		const n = secNormal(), r = secRight(n);
		const s = n.dot(sec.p);
		let s0 = s - sec.thick / 2, s1 = s + sec.thick / 2;
		if (sec.rest) { s0 = s; s1 = spanAlong(n)[1] + pad; } // everything beyond the cut, seen from the front
		const t = r.x * c.x + r.y * c.y, sm = (s0 + s1) / 2;
		v.rotation.set(0, 0, Math.atan2(n.y, n.x)); // box x axis across the cut
		v.position.set(n.x * sm + r.x * t, n.y * sm + r.y * t, c.z);
		v.scale.set(Math.max(0.005, s1 - s0), Math.hypot(size.x, size.y) + 2 * pad, size.z + 2 * pad);
	}
	v.updateMatrixWorld(true);
	syncSectionUI();
	drawMapState();
}

const thickFromSlider = (x) => 0.02 * Math.pow(250, x / 100); // 2 cm … 5 m
const sliderFromThick = (t) => (100 * Math.log(t / 0.02)) / Math.log(250);
const cmOrM = (t) => (t < 1 ? `${Math.round(t * 100)} ס"מ` : `${t.toFixed(2)} מ'`);

function syncSectionUI() {
	const b = sec.bounds, horiz = sec.kind === "h";
	$("secH").classList.toggle("active", horiz);
	$("secV").classList.toggle("active", !horiz);
	$("secAngleBox").hidden = horiz;
	$("secRestLabel").textContent = horiz ? "כל מה שמתחת לחתך" : "כל מה שמאחורי החתך";
	$("secRest").checked = sec.rest;
	$("secOrtho").classList.toggle("active", sec.ortho);
	$("sec3d").classList.toggle("active", !sec.ortho);
	const pos = $("secPos");
	if (horiz) {
		pos.min = b.min.z.toFixed(2); pos.max = b.max.z.toFixed(2); pos.value = sec.z;
		const floor = map.levels[level].z;
		$("secPosLabel").textContent = "גובה החתך מעל הרצפה";
		$("secPosOut").textContent = `${(sec.z - floor).toFixed(2)} מ'  (Z ${sec.z.toFixed(2)})`;
	} else {
		const n = secNormal(), [smin, smax] = spanAlong(n), s = n.dot(sec.p);
		pos.min = smin.toFixed(2); pos.max = smax.toFixed(2); pos.value = s;
		$("secPosLabel").textContent = "מיקום החתך";
		$("secPosOut").textContent = `${(s - smin).toFixed(2)} / ${(smax - smin).toFixed(1)} מ'`;
		$("secAngle").value = sec.az;
		$("secAngleOut").textContent = `${sec.az.toFixed(1)}°`;
	}
	$("secThick").value = sliderFromThick(sec.thick);
	$("secThickOut").textContent = sec.rest ? "—" : cmOrM(sec.thick);
	$("secThick").disabled = sec.rest;
}

// move the cut to an absolute position along its slider axis
function setSectionPos(value) {
	const b = sec.bounds;
	if (sec.kind === "h") {
		sec.z = clamp(value, b.min.z, b.max.z);
	} else {
		const n = secNormal(), [smin, smax] = spanAlong(n);
		const s = clamp(value, smin, smax);
		sec.p.addScaledVector(n, s - n.dot(sec.p));
	}
	updateSection();
}
function nudgeSection(delta) {
	setSectionPos(sec.kind === "h" ? sec.z + delta : secNormal().dot(sec.p) + delta);
}
function setSectionAz(az) {
	sec.az = ((az % 360) + 360) % 360;
	// keep the cut line inside the building when it turns
	const n = secNormal(), [smin, smax] = spanAlong(n), s = n.dot(sec.p);
	sec.p.addScaledVector(n, clamp(s, smin, smax) - s);
	updateSection();
	if (sec.ortho) sectionView();
}

// 2D drawing view: orthographic camera looking straight at the cut
class OrthoControls extends Potree.EventDispatcher {
	constructor(viewer) {
		super();
		this.viewer = viewer;
		this.sceneControls = new THREE.Scene();
		this.enabled = false;
		this.addEventListener("drag", (e) => {
			if (e.drag.object !== null) return; // dragging a measurement marker
			const view = viewer.scene.view, wpp = (2 * view.radius) / dom.clientWidth;
			view.pan(-e.drag.lastDrag.x * wpp, e.drag.lastDrag.y * wpp);
		});
		this.addEventListener("mousewheel", (e) => {
			// zoom toward the cursor: the point under it stays in place
			const view = viewer.scene.view, aspect = dom.clientWidth / dom.clientHeight;
			const r0 = view.radius, r1 = clamp(r0 * (e.delta > 0 ? 0.85 : 1 / 0.85), 0.3, 500);
			const nx = (lastMouse.x / dom.clientWidth) * 2 - 1, ny = 1 - (lastMouse.y / dom.clientHeight) * 2;
			view.pan(nx * (r0 - r1), (ny * (r0 - r1)) / aspect);
			view.radius = r1;
		});
	}
	setScene() {}
	stop() {}
	update() {}
}
const orthoControls = new OrthoControls(viewer);

function sectionFrame() {
	const b = sec.bounds, c = b.getCenter(new THREE.Vector3()), size = b.getSize(new THREE.Vector3());
	if (sec.kind === "h") {
		return { target: new THREE.Vector3(c.x, c.y, sec.z), halfW: size.x / 2, halfH: size.y / 2 };
	}
	const n = secNormal(), r = secRight(n), s = n.dot(sec.p), [t0, t1] = spanAlong(r), tm = (t0 + t1) / 2;
	return { target: new THREE.Vector3(n.x * s + r.x * tm, n.y * s + r.y * tm, c.z), halfW: (t1 - t0) / 2, halfH: size.z / 2 };
}
function sectionView() {
	sec.ortho = true;
	const view = viewer.scene.view, aspect = dom.clientWidth / dom.clientHeight;
	viewer.setCameraMode(Potree.CameraMode.ORTHOGRAPHIC);
	viewer.setControls(orthoControls);
	const { target, halfW, halfH } = sectionFrame();
	if (sec.kind === "h") { view.yaw = 0; view.pitch = -Math.PI / 2; } // plan, map-up on top
	else { view.yaw = -THREE.MathUtils.degToRad(sec.az); view.pitch = 0; }
	// orthographic: radius sets the visible half-width; the camera sits on the target's line of sight
	view.radius = Math.max(halfW, halfH * aspect) * 1.08 + 0.3;
	view.position.copy(target).addScaledVector(view.direction, -view.radius);
	syncSectionUI();
	setModeButtons();
}
function section3D() {
	sec.ortho = false;
	viewer.setCameraMode(Potree.CameraMode.PERSPECTIVE);
	navMode = "rotate";
	viewer.setControls(viewer.orbitControls);
	setModeButtons();
	const { target, halfW, halfH } = sectionFrame();
	const R = Math.max(halfW, halfH) * 1.05 + 2;
	let pos;
	if (sec.kind === "h") {
		pos = target.clone().add(new THREE.Vector3(-0.25 * R, -0.75 * R, 0.85 * R));
	} else {
		const n = secNormal(), r = secRight(n);
		pos = target.clone().add(new THREE.Vector3(-n.x * R + r.x * 0.45 * R, -n.y * R + r.y * 0.45 * R, 0.4 * R));
	}
	viewer.scene.view.setView(pos.toArray(), target.toArray(), 500);
	syncSectionUI();
}

async function openSection(kind) {
	endTour();
	$("poiPanel").hidden = true; // opens in the same place
	$("btnPoiList").classList.remove("active");
	toggleStrip(false); // it would cover the drawing
	if (mode === "pano") enterCloud(false);
	showWhere(kind === "v" ? "חתך אנכי" : "חתך אופקי");
	await loadBounds();
	const b = sec.bounds;
	if (!sec.vol) {
		sec.vol = new Potree.BoxVolume();
		sec.vol.clip = true;
		sec.vol.visible = false; // only clips; the cut itself is what you see
		sec.vol.name = "section";
	}
	if (!sec.on) {
		sec.on = true;
		viewer.scene.addVolume(sec.vol);
		viewer.setClipTask(Potree.ClipTask.SHOW_INSIDE);
		sec.z = clamp(map.levels[level].z + 1.2, b.min.z, b.max.z); // usual plan cut height
		const piv = viewer.scene.view.getPivot();
		sec.p.set(clamp(piv.x, b.min.x, b.max.x), clamp(piv.y, b.min.y, b.max.y));
		markers.visible = false; // panorama markers would clutter the drawing
		$("sectionPanel").hidden = false;
		$("btnSection").classList.add("active");
		setModeButtons();
	}
	sec.kind = kind;
	if (kind === "v" && !sec.azSet) {
		await wallAzimuth();
		sec.az = snapToWalls(THREE.MathUtils.radToDeg(-viewer.scene.view.yaw)); // the wall-facing direction nearest to the view
		sec.azSet = true;
	}
	updateSection();
	sec.ortho ? sectionView() : section3D();
}
function closeSection() {
	if (!sec.on) return;
	sec.on = false;
	if (mode === "cloud") showWhere(showMesh ? "מודל תלת־ממדי" : "ענן נקודות");
	viewer.scene.removeVolume(sec.vol);
	viewer.setClipTask(Potree.ClipTask.HIGHLIGHT); // Potree's default; no effect without clip boxes
	viewer.setCameraMode(Potree.CameraMode.PERSPECTIVE);
	if (viewer.getControls() === orthoControls) applyNavControls();
	markers.visible = mode === "cloud";
	$("sectionPanel").hidden = true;
	$("btnSection").classList.remove("active");
	setModeButtons();
	drawMapState();
}

function drawSectionOnMap() {
	if (!secLayer) return;
	secLayer.innerHTML = "";
	if (!sec.on || sec.kind !== "v" || !sec.bounds) return;
	const n = secNormal(), r = secRight(n), c = sec.bounds.getCenter(new THREE.Vector3());
	const s = n.dot(sec.p), t = r.x * c.x + r.y * c.y;
	const q = new THREE.Vector2(n.x * s + r.x * t, n.y * s + r.y * t); // middle of the cut line
	const k = mapScale(), L = 400;
	const [x0, y0] = toMap(q.x - r.x * L, q.y - r.y * L), [x1, y1] = toMap(q.x + r.x * L, q.y + r.y * L);
	const line = document.createElementNS(svgNS, "line");
	line.setAttribute("x1", x0); line.setAttribute("y1", y0); line.setAttribute("x2", x1); line.setAttribute("y2", y1);
	line.setAttribute("class", "secLine");
	line.setAttribute("stroke-width", 2.5 * k);
	// arrow: which way the section view looks
	const [qx, qy] = toMap(q.x, q.y), dx = n.x, dy = -n.y, px = -dy, py = dx;
	const tri = document.createElementNS(svgNS, "path");
	tri.setAttribute("d", `M${qx + dx * 16 * k},${qy + dy * 16 * k} L${qx + px * 8 * k},${qy + py * 8 * k} L${qx - px * 8 * k},${qy - py * 8 * k} Z`);
	tri.setAttribute("class", "secArrow");
	secLayer.append(line, tri);
}

$("btnSection").addEventListener("click", () => (sec.on ? closeSection() : openSection(sec.kind)));
$("btnSectionClose").addEventListener("click", closeSection);
$("secH").addEventListener("click", () => openSection("h"));
$("secV").addEventListener("click", () => openSection("v"));
$("secPos").addEventListener("input", (e) => setSectionPos(parseFloat(e.target.value)));
$("secMinus").addEventListener("click", (e) => nudgeSection(e.shiftKey ? -0.5 : -0.05));
$("secPlus").addEventListener("click", (e) => nudgeSection(e.shiftKey ? 0.5 : 0.05));
$("secThick").addEventListener("input", (e) => { sec.thick = thickFromSlider(parseFloat(e.target.value)); updateSection(); });
$("secAngle").addEventListener("input", (e) => setSectionAz(parseFloat(e.target.value)));
$("secAlign").addEventListener("click", async () => { await wallAzimuth(); setSectionAz(snapToWalls(sec.az)); });
$("secRotate").addEventListener("click", () => setSectionAz(sec.az + 90));
$("secFlip").addEventListener("click", () => setSectionAz(sec.az + 180));
$("secRest").addEventListener("change", (e) => { sec.rest = e.target.checked; updateSection(); });
$("secOrtho").addEventListener("click", sectionView);
$("sec3d").addEventListener("click", section3D);
window.addEventListener("keydown", (e) => {
	if (!sec.on || e.target.closest("input, textarea, select")) return;
	const step = e.shiftKey ? 0.5 : 0.05;
	if (e.key === "ArrowUp" || e.key === "ArrowRight") { nudgeSection(step); e.preventDefault(); }
	else if (e.key === "ArrowDown" || e.key === "ArrowLeft") { nudgeSection(-step); e.preventDefault(); }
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
	leaveMeshForTool();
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
let coneEl = null, poiLayer = null, secLayer = null;
function drawMap() {
	$("mapImg").src = `${BASE}/data/${map.levels[level].image}`;
	svg.innerHTML = "";
	panoDots.clear();
	secLayer = document.createElementNS(svgNS, "g");
	svg.append(secLayer);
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
	drawSectionOnMap();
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

// ---------------------------------------------------------------- views (strip of pictures) and tour
// Saved views come from the admin (views.json on the server); without any, the default
// views from make_views.py are used. "The whole building" is always first.
const homeView = autoViews.find((v) => v.kind === "home") || { id: "home", title: "כל המבנה", kind: "home" };
const listViews = () => [homeView, ...(savedViews.length ? savedViews : autoViews.filter((v) => v.kind !== "home"))];
const thumbUrl = (v) => (!v.thumb ? "" : v.thumb.startsWith("data:") ? v.thumb : `${BASE}/data/${v.thumb}`);
let currentViewId = null, arrivingTitle = null;

function showWhere(text) { $("where").textContent = text || ""; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nextFrame = () => new Promise((r) => requestAnimationFrame(r));

// camera move in the cloud; resolves on arrival (Potree skips the callback when duration is 0)
function flyTo(cam, target, duration) {
	return new Promise((res) => {
		if (!duration) { viewer.scene.view.setView(cam, target, 0); res(); }
		else viewer.scene.view.setView(cam, target, duration, res);
	});
}
// turn the look direction inside a panorama, the short way round
async function turnTo(yaw, pitch, ms = 800) {
	const view = viewer.scene.view, y0 = view.yaw, p0 = view.pitch;
	const dy = Math.atan2(Math.sin(yaw - y0), Math.cos(yaw - y0));
	const t0 = performance.now();
	for (let t = 0; t < 1; ) {
		t = Math.min(1, (performance.now() - t0) / ms);
		const s = t * t * (3 - 2 * t);
		view.yaw = y0 + dy * s; view.pitch = p0 + (pitch - p0) * s;
		await nextFrame();
	}
}

// overview like the cover picture: across the long side, from above, ceilings hidden
function homeFrame() {
	const b = sec.bounds, c = b.getCenter(new THREE.Vector3()), size = b.getSize(new THREE.Vector3());
	const yaw = homeView.yaw ?? (size.x >= size.y ? Math.PI / 6 : Math.PI * 2 / 3);
	const pitch = homeView.pitch ?? -0.7;
	const dir = new THREE.Vector3(-Math.sin(yaw) * Math.cos(pitch), Math.cos(yaw) * Math.cos(pitch), Math.sin(pitch));
	const right = new THREE.Vector3(Math.cos(yaw), Math.sin(yaw), 0);
	const target = new THREE.Vector3(c.x, c.y, map.levels[0].z + 1);
	// footprint corners seen from this direction: fit their spread on the screen
	let w = 0, hgt = 0;
	const up = new THREE.Vector3().crossVectors(right, dir);
	for (const x of [b.min.x, b.max.x]) for (const y of [b.min.y, b.max.y]) for (const z of [map.levels[0].z, map.levels[0].z + 2.5]) {
		const d = new THREE.Vector3(x, y, z).sub(target);
		w = Math.max(w, Math.abs(d.dot(right))); hgt = Math.max(hgt, Math.abs(d.dot(up)));
	}
	const vHalf = THREE.MathUtils.degToRad(70) / 2, aspect = dom.clientWidth / dom.clientHeight;
	const hHalf = Math.atan(Math.tan(vHalf) * aspect);
	const dist = Math.max(w / Math.tan(hHalf), hgt / Math.tan(vHalf)) * 1.12 + 2;
	return { cam: target.clone().addScaledVector(dir, -dist).toArray(), target: target.toArray() };
}

async function goToView(v, duration = 1500) {
	currentViewId = v.id;
	markCurrentCard();
	if (v.kind === "pano") {
		const p = panoById.get(v.pano);
		if (!p) return;
		if (v.fov) viewer.setFOV(v.fov);
		if (mode === "pano" && current === p) { showWhere(v.title); await turnTo(v.yaw, v.pitch); return; }
		arrivingTitle = v.title;
		await enterPano(p, { look: { yaw: v.yaw, pitch: v.pitch } });
		return;
	}
	if (sec.on) closeSection();
	const f = v.kind === "home" ? homeFrame() : { cam: v.cam, target: v.target };
	if (mode === "pano") { enterCloud(false, false); currentViewId = v.id; markCurrentCard(); }
	viewer.setFOV(70);
	navMode = "rotate";
	applyNavControls();
	setModeButtons();
	showWhere(v.title);
	await flyTo(f.cam, f.target, duration);
}

function markCurrentCard() {
	document.querySelectorAll(".viewCard").forEach((c) => c.classList.toggle("current", c.dataset.id === currentViewId));
}
function renderViews() {
	const box = $("viewCards");
	box.innerHTML = "";
	if (IS_ADMIN) {
		const add = document.createElement("button");
		add.className = "viewCard add";
		add.innerHTML = '<span class="pic"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg></span><span class="name">שמירת המבט הנוכחי</span>';
		add.addEventListener("click", saveViewFlow);
		box.append(add);
	}
	for (const v of listViews()) {
		const card = document.createElement("button");
		card.className = "viewCard";
		card.dataset.id = v.id;
		const pic = document.createElement("span");
		pic.className = "pic";
		if (v.thumb) pic.style.backgroundImage = `url("${thumbUrl(v)}")`;
		const name = document.createElement("span");
		name.className = "name";
		name.textContent = v.title;
		card.append(pic, name);
		card.addEventListener("click", () => { endTour(); goToView(v); });
		if (IS_ADMIN && savedViews.includes(v)) {
			const del = document.createElement("span");
			del.className = "del"; del.textContent = "✕"; del.title = "מחיקת התצוגה";
			del.addEventListener("click", async (ev) => {
				ev.stopPropagation();
				if (!confirm(`למחוק את התצוגה "${v.title}"?`)) return;
				const r = await fetch(api(`/views/${encodeURIComponent(v.id)}`), { method: "DELETE" });
				if (!r.ok) { alert("המחיקה נכשלה"); return; }
				savedViews.splice(savedViews.indexOf(v), 1);
				renderViews();
			});
			card.append(del);
		}
		box.append(card);
	}
	markCurrentCard();
}
function toggleStrip(open = $("strip").hidden) {
	if (open && innerWidth < 1200 && !$("mapPanel").hidden) showMap(false); // no room for both
	$("strip").hidden = !open;
	$("btnViews").setAttribute("aria-expanded", String(open));
}
$("btnViews").addEventListener("click", () => toggleStrip());

// admin: keep the current view, with a picture of the screen
function currentViewState() {
	const v = viewer.scene.view;
	if (mode === "pano" && current) return { kind: "pano", pano: current.id, yaw: v.yaw, pitch: v.pitch, fov: viewer.getFOV() };
	return { kind: "cloud", cam: v.position.toArray(), target: v.getPivot().toArray() };
}
function captureThumb() {
	viewer.render(); // draw now and read the canvas before the browser clears it
	const src = viewer.renderer.domElement, W = 384, H = 216;
	const c = document.createElement("canvas");
	c.width = W; c.height = H;
	const g = c.getContext("2d");
	g.fillStyle = "#eef2f6"; // the page backdrop behind the transparent canvas
	g.fillRect(0, 0, W, H);
	const sw = src.width, sh = src.height;
	const [cw, ch] = sw / sh > W / H ? [sh * W / H, sh] : [sw, sw * H / W];
	g.drawImage(src, (sw - cw) / 2, (sh - ch) / 2, cw, ch, 0, 0, W, H);
	return c.toDataURL("image/jpeg", 0.82);
}
function saveViewFlow() {
	closePopups();
	const state = currentViewState(), thumb = captureThumb();
	const dlg = $("viewDialog");
	$("viewThumb").src = thumb;
	$("viewTitle").value = "";
	dlg.showModal();
	dlg.onclose = async () => {
		if (dlg.returnValue !== "ok") return;
		const r = await fetch(api("/views"), {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...state, title: $("viewTitle").value, thumb }),
		});
		if (!r.ok) { alert("השמירה נכשלה"); return; }
		const v = await r.json();
		savedViews.push(v);
		currentViewId = v.id;
		renderViews();
		toggleStrip(true);
		hint("התצוגה נשמרה. הסיור עובר עכשיו על התצוגות השמורות");
		setTimeout(() => hint(""), 3000);
	};
}
$("mSaveView").addEventListener("click", saveViewFlow);

// tour: every view in turn, a slow drift at each, until the end or a touch on the model
const tour = { on: false, paused: false, skip: false, i: 0, run: 0 };
const DWELL = 5500;
function drift(dt) {
	const view = viewer.scene.view;
	if (mode === "pano") { view.yaw -= dt * 0.00007; return; }
	const piv = view.getPivot();
	view.yaw -= dt * 0.00005;
	view.position.copy(piv).addScaledVector(view.direction, -view.radius);
}
function setTourUI(n, frac) {
	$("tourStep").textContent = `${Math.min(tour.i + 1, n)} מתוך ${n}`;
	$("tourProgress").firstElementChild.style.width = `${((tour.i + frac) / n) * 100}%`;
}
async function startTour() {
	const list = listViews();
	if (!list.length) return;
	viewer.dispatchEvent({ type: "cancel_insertions" });
	endTool();
	closePopups();
	if (sec.on) closeSection();
	toggleStrip(false);
	const run = ++tour.run;
	Object.assign(tour, { on: true, paused: false, skip: false, i: 0 });
	$("bar").hidden = true;
	$("tourBar").hidden = false;
	$("tourPause").textContent = "השהיה";
	while (tour.on && tour.run === run && tour.i < list.length) {
		setTourUI(list.length, 0);
		await goToView(list[tour.i], 2200);
		let t = 0, last = performance.now();
		while (tour.on && tour.run === run && !tour.skip && t < DWELL) {
			await nextFrame();
			const now = performance.now(), dt = Math.min(100, now - last);
			last = now;
			if (tour.paused) continue;
			t += dt;
			drift(dt);
			setTourUI(list.length, t / DWELL);
		}
		tour.skip = false;
		tour.i++;
	}
	if (tour.on && tour.run === run) {
		endTour();
		hint("הסיור הסתיים");
		setTimeout(() => { if ($("hint").textContent === "הסיור הסתיים") hint(""); }, 2500);
	}
}
function endTour() {
	if (!tour.on) return;
	tour.on = false;
	tour.run++;
	if (window.TWEEN) TWEEN.removeAll(); // stop a camera flight that is under way
	$("bar").hidden = false;
	$("tourBar").hidden = true;
}
$("btnTour").addEventListener("click", startTour);
$("tourPause").addEventListener("click", () => {
	tour.paused = !tour.paused;
	$("tourPause").textContent = tour.paused ? "המשך" : "השהיה";
});
$("tourNext").addEventListener("click", () => { tour.skip = true; tour.paused = false; $("tourPause").textContent = "השהיה"; });
$("tourExit").addEventListener("click", endTour);

// ---------------------------------------------------------------- header menu, zoom, full screen
$("btnMore").addEventListener("click", (e) => {
	e.stopPropagation();
	const open = $("menu").hidden;
	closePopups();
	$("menu").hidden = !open;
	$("btnMore").setAttribute("aria-expanded", String(open));
});
$("mHome").addEventListener("click", () => { closePopups(); endTour(); goToView(homeView); });
$("mTurn").addEventListener("click", () => {
	closePopups();
	const view = viewer.scene.view;
	if (mode === "pano") { turnTo(view.yaw + Math.PI, view.pitch, 700); return; }
	const piv = view.getPivot(), cam = view.position.clone();
	const other = new THREE.Vector3(2 * piv.x - cam.x, 2 * piv.y - cam.y, cam.z); // same height, opposite side
	flyTo(other.toArray(), piv.toArray(), 900);
});
$("btnCeiling").addEventListener("click", () => { ceilingHidden = !ceilingHidden; applyCeiling(); });
$("btnTools").addEventListener("click", () => { closePopups(); document.body.classList.toggle("potreeTools"); viewer.toggleSidebar(); });
$("mHelp").addEventListener("click", () => { closePopups(); $("helpDialog").showModal(); });

$("zoomIn").addEventListener("click", () => zoomStep(1));
$("zoomOut").addEventListener("click", () => zoomStep(-1));
$("zoomReset").addEventListener("click", () => {
	if (mode === "pano") { viewer.setFOV(70); turnTo(viewer.scene.view.yaw, 0, 400); }
	else goToView(homeView);
});

$("btnFull").addEventListener("click", () => {
	if (document.fullscreenElement) document.exitFullscreen();
	else document.documentElement.requestFullscreen?.().catch(() => {});
});
document.addEventListener("fullscreenchange", () => $("btnFull").classList.toggle("active", !!document.fullscreenElement));

// ---------------------------------------------------------------- floors, map, points of interest
function setLevel(n) {
	if (n === level) return;
	const dz = map.levels[n].z - map.levels[level].z;
	level = n;
	$("levelSel").value = n;
	document.querySelectorAll("#levels button").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.level === n)));
	drawMap();
	applyCeiling();
	if (mode === "pano") {
		const here = viewer.scene.view.position;
		const same = panos.filter((p) => p.level === n);
		if (same.length) enterPano(same.reduce((a, p) => (Math.hypot(p.position[0] - here.x, p.position[1] - here.y) < Math.hypot(a.position[0] - here.x, a.position[1] - here.y) ? p : a)));
	} else {
		const v = viewer.scene.view, piv = v.getPivot();
		flyTo(v.position.clone().setZ(v.position.z + dz).toArray(), piv.setZ(piv.z + dz).toArray(), 700);
	}
}
if (map.levels.length > 1) {
	for (const l of map.levels) {
		const b = document.createElement("button");
		b.dataset.level = l.level;
		b.textContent = `קומה ${l.level + 1}`;
		b.setAttribute("aria-pressed", String(l.level === level));
		b.addEventListener("click", () => setLevel(l.level));
		$("levels").append(b);
	}
	$("levels").hidden = false;
}
$("levelSel").addEventListener("change", (e) => setLevel(+e.target.value));

function showMap(open) {
	$("mapPanel").hidden = !open;
	$("btnMap").classList.toggle("active", open);
	document.body.classList.toggle("mapOpen", open);
	if (open && innerWidth < 1200 && !$("strip").hidden) toggleStrip(false);
	if (open) requestAnimationFrame(drawMapState);
}
$("btnMap").addEventListener("click", () => showMap($("mapPanel").hidden));
$("btnMapClose").addEventListener("click", () => showMap(false));
showMap(innerWidth > 900 && innerHeight > 640);

$("btnPoiList").addEventListener("click", () => {
	if (!$("poiPanel").hidden && sec.on) closeSection(); // both open in the same place
	$("btnPoiList").classList.toggle("active", !$("poiPanel").hidden);
});
$("btnPoiClose").addEventListener("click", () => $("btnPoiList").classList.remove("active"));

// ---------------------------------------------------------------- share link, start
function stateHash() {
	const v = viewer.scene.view;
	const f = (n) => n.toFixed(3);
	if (mode === "pano" && current) return `#pano=${current.id}&yaw=${f(v.yaw)}&pitch=${f(v.pitch)}&fov=${Math.round(viewer.getFOV())}`;
	const t = v.getPivot();
	return `#cam=${[v.position.x, v.position.y, v.position.z].map(f)}&target=${[t.x, t.y, t.z].map(f)}${showMesh ? "&model=1" : ""}`;
}
// read the link before anything can rewrite it; keep it in step only once the first view is set
const h = new URLSearchParams(location.hash.slice(1));
let started = false;
let hashTimer = null;
function saveHashSoon() {
	if (!started) return;
	clearTimeout(hashTimer);
	hashTimer = setTimeout(() => history.replaceState(null, "", stateHash()), 400);
}
$("btnShare").addEventListener("click", async () => {
	history.replaceState(null, "", stateHash());
	try { await navigator.clipboard.writeText(location.href); hint("הקישור למבט הזה הועתק"); }
	catch { prompt("קישור למבט הנוכחי:", location.href); }
	setTimeout(() => { if ($("hint").textContent === "הקישור למבט הזה הועתק") hint(""); }, 1800);
});

drawMap();
renderViews();
await loadBounds();

if (h.get("pano") && panoById.has(h.get("pano"))) {
	const fov = parseFloat(h.get("fov"));
	if (fov) viewer.setFOV(fov);
	enterPano(panoById.get(h.get("pano")), {
		look: { yaw: parseFloat(h.get("yaw")) || 0, pitch: parseFloat(h.get("pitch")) || 0 }, animate: false,
	});
} else if (h.get("cam") && h.get("target")) {
	navMode = "rotate";
	applyNavControls();
	viewer.scene.view.setView(h.get("cam").split(",").map(Number), h.get("target").split(",").map(Number));
	setModeButtons();
	showWhere("מבט תלת־ממדי");
	if (h.get("model") && meshInfo) await setKind("mesh");
} else {
	await goToView(homeView, 0); // open on the whole building, like the cover picture
}
setModeButtons();
started = true;
setInterval(() => {
	const s = stateHash();
	if (s !== location.hash) history.replaceState(null, "", s);
}, 1000);

// the cover picture fades into the live model
setTimeout(() => {
	$("loading").classList.add("done");
	setTimeout(() => $("loading").remove(), 600);
}, 400);
