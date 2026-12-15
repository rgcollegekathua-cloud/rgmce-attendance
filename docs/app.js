"use strict";

/* ============================================================
 * RGMCE Teacher Attendance - frontend
 * After deploying the Apps Script backend, paste its Web App URL
 * into ENDPOINT below, then reload this page.
 * ============================================================ */

var CONFIG = {
  ENDPOINT: "https://script.google.com/macros/s/AKfycbw7yrGHk_4FXOO7VZq9rLTixSqbJFHHzxDlz3V1fuH12MBQ2JcLfaqSk5Mq348BJBgX/exec",
  GPS_TIMEOUT_MS: 20000,
  GPS_HIGH_ACCURACY: true,
  STORAGE_KEY: "rgmce_teacher_id",
  // The college opens at 8:00 AM and closes at 3:00 PM IST. Arrival, Departure
  // and Leave are only available inside this window.
  WINDOW_START_MINUTES: 480,
  WINDOW_END_MINUTES: 900,
  REFRESH_MS: 60000,
  // Gateway URL for genuine Wi-Fi verification (e.g. a Cloudflare Worker).
  // Leave empty until the gateway is deployed and verified. See DEPLOYMENT.md.
  WIFI_VERIFIER_URL: "https://rgmce-attendance-gateway.ramsinghmhomad.workers.dev"
};

function isLocalTestBuild() {
  if (typeof window === "undefined" || !window.location) return false;
  var host = String(window.location.hostname || "").toLowerCase();
  // Localhost plus the common HTTPS tunnels used to test the camera on a phone.
  // These are never the production (GitHub Pages) host.
  var localHost = host === "localhost" || host === "127.0.0.1" || host === "[::1]" ||
    host.slice(-8) === ".loca.lt" || host.slice(-15) === ".ngrok-free.app" ||
    host.slice(-18) === ".trycloudflare.com";
  if (!localHost) return false;
  try {
    var params = new URLSearchParams(window.location.search || "");
    return params.get("localTest") === "1";
  } catch (e) {
    return false;
  }
}

var LOCAL_TEST_MODE = isLocalTestBuild();

var state = {
  teacher: null,
  pendingTeacher: null,
  serverConfig: null,
  configError: null,
  configPromise: null,
  serverOffsetMs: null,
  todayData: null,
  todayDate: null,
  clockTimer: null,
  busy: false
};

function $(id) {
  return document.getElementById(id);
}

function showView(id) {
  ["view-loading", "view-id", "view-confirm", "view-home", "view-error"].forEach(function (v) {
    $(v).classList.toggle("hidden", v !== id);
  });
}

var messageTimer = null;

function showMessage(text, kind) {
  var el = $("message");
  el.textContent = text;
  el.className = "message " + (kind || "info");
  el.classList.remove("hidden");
  if (messageTimer) clearTimeout(messageTimer);
  messageTimer = setTimeout(function () {
    el.classList.add("hidden");
  }, 4500);
}

function setBusy(busy) {
  state.busy = busy;
  var btnArr = $("btn-arrival");
  var btnDep = $("btn-departure");
  var btnLeave = $("btn-leave");
  if (busy) {
    if (btnArr) btnArr.disabled = true;
    if (btnDep) btnDep.disabled = true;
    if (btnLeave) btnLeave.disabled = true;
  } else {
    updateActionButtons(state.todayData);
  }
}

function prettyDate() {
  return new Date().toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric"
  });
}

function callBackend(payload) {
  if (!CONFIG.ENDPOINT) {
    return Promise.reject(new Error("App is not configured yet. The owner must add the Apps Script URL in app.js."));
  }
  return fetch(CONFIG.ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(payload)
  }).then(function (res) {
    if (!res.ok) throw new Error("Server error (HTTP " + res.status + ").");
    return res.json();
  }).then(function (data) {
    if (!data || data.ok !== true) {
      throw new Error(data && data.error ? data.error : "Unexpected server response.");
    }
    return data;
  });
}

// The college location and the marking window both come from the server.
// If the configuration cannot be loaded there is no safe fallback: the GPS
// based actions stay disabled so a teacher is never rejected for the wrong
// reason. Leave does not need a location, so it keeps working.
function loadServerConfig(force) {
  if (force) state.serverConfig = null;
  if (state.serverConfig) return Promise.resolve(state.serverConfig);
  if (state.configPromise) return state.configPromise;
  var pending = callBackend({ action: "config" }).then(function (data) {
    var cfg = {
      lat: Number(data.collegeLat),
      lng: Number(data.collegeLng),
      radiusM: Number(data.radiusM),
      maxAccuracyM: Number(data.maxAccuracyM) || 150,
      requireFace: data.requireFace === true,
      requireWifi: data.requireWifi === true,
      faceMatchThreshold: data.faceMatchThreshold == null ? 0.6 : Number(data.faceMatchThreshold),
      faceConfigValid: data.faceConfigValid !== false
    };
    if (isNaN(cfg.lat) || isNaN(cfg.lng)) {
      throw new Error("College coordinates are not configured on the server.");
    }
    state.serverConfig = cfg;
    state.configError = null;
    return cfg;
  }).catch(function (err) {
    state.serverConfig = null;
    state.configError = err.message || String(err);
    if (typeof console !== "undefined" && console.error) {
      console.error("College location could not be loaded:", state.configError);
    }
    throw new Error(
      "Could not load the college location from the server. Check your internet connection, " +
      "and ask the admin if it keeps happening."
    );
  });
  state.configPromise = pending;
  pending.then(clearConfigPromise, clearConfigPromise);
  return pending;
}

function clearConfigPromise() {
  state.configPromise = null;
}

function identify(teacherId) {
  return callBackend({ action: "identify", teacherId: teacherId }).then(function (data) {
    return { teacherId: data.teacherId, name: data.name };
  });
}

function loadToday() {
  return callBackend({ action: "today", teacherId: state.teacher.teacherId }).then(function (data) {
    state.todayData = data || {};
    state.todayDate = state.todayData.date || null;
    applyServerClock(state.todayData);
    renderToday(state.todayData);
    updateActionButtons(state.todayData);
  });
}

// The server is the source of truth for the clock. The offset between the
// server time and this device is stored once, so the buttons can switch
// themselves off exactly at 3:00 PM even if the page stays open.
function applyServerClock(data) {
  var d = data || {};
  if (!d.date || !d.serverTime) return;
  var m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(d.serverTime).trim());
  if (!m) return;
  var serverEpoch = Date.parse(
    d.date + "T" + m[1] + ":" + m[2] + ":" + (m[3] || "00") + "+05:30"
  );
  if (isNaN(serverEpoch)) return;
  state.serverOffsetMs = serverEpoch - Date.now();
}

function istMinutesOfDay(date) {
  var shifted = new Date(date.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  return shifted.getHours() * 60 + shifted.getMinutes();
}

function istDateKey(date) {
  var shifted = new Date(date.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  return shifted.getFullYear() + "-" + pad2(shifted.getMonth() + 1) + "-" + pad2(shifted.getDate());
}

function pad2(n) {
  return (n < 10 ? "0" : "") + n;
}

// True while the college is open: 8:00 AM to 2:59 PM IST.
function isAttendanceOpenNow(data) {
  var now = Date.now();
  if (state.serverOffsetMs != null) now += state.serverOffsetMs;
  var minutes = istMinutesOfDay(new Date(now));
  if (state.serverOffsetMs != null) {
    return minutes >= CONFIG.WINDOW_START_MINUTES && minutes < CONFIG.WINDOW_END_MINUTES;
  }
  var d = data || {};
  if (typeof d.attendanceOpen === "boolean") return d.attendanceOpen;
  return minutes >= CONFIG.WINDOW_START_MINUTES && minutes < CONFIG.WINDOW_END_MINUTES;
}

// Keeps the buttons in step with the clock: they switch off at 3:00 PM and
// come back on at 8:00 AM the next day, and a new day reloads the status.
function startClockWatcher() {
  if (typeof setInterval !== "function") return;
  if (state.clockTimer) clearInterval(state.clockTimer);
  state.clockTimer = setInterval(function () {
    if (!state.teacher) return;
    var offset = state.serverOffsetMs == null ? 0 : state.serverOffsetMs;
    var currentDate = istDateKey(new Date(Date.now() + offset));
    if (state.todayDate && currentDate !== state.todayDate) {
      loadToday().catch(function () { updateActionButtons(state.todayData); });
      return;
    }
    updateActionButtons(state.todayData);
  }, CONFIG.REFRESH_MS);
}

function formatTimeToAmPm(timeStr) {
  if (!timeStr) return "-";
  var s = String(timeStr).trim();
  // Handle ISO timestamp like 1899-12-30T03:58:41.000Z (Sheets time stored as Date)
  var iso = /^\d{4}-\d{2}-\d{2}T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (iso) {
    var h = parseInt(iso[1], 10);
    var min = iso[2];
    var sec = iso[3] ? parseInt(iso[3], 10) : 0;
    // If it's Zulu time or from 1899 sentinel, convert to IST (+05:30)
    if (s.indexOf('Z') !== -1 || s.indexOf('+') !== -1 || s.indexOf('-') !== -1 && s.indexOf('T') !== -1) {
      var totalMinutes = h * 60 + parseInt(min, 10) + sec / 60;
      totalMinutes = totalMinutes + 330; // +5:30 for IST
      totalMinutes = ((totalMinutes % 1440) + 1440) % 1440;
      h = Math.floor(totalMinutes / 60);
      min = String(Math.round(totalMinutes % 60)).padStart(2, '0');
    }
    var ampm = h >= 12 ? "PM" : "AM";
    var h12 = h % 12;
    if (h12 === 0) h12 = 12;
    return String(h12).padStart(2, '0') + ":" + String(min).padStart(2, '0') + " " + ampm;
  }
  var m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
  if (!m) return s;
  var hh = parseInt(m[1], 10);
  var mm = m[2];
  var ampm2 = hh >= 12 ? "PM" : "AM";
  var h122 = hh % 12;
  if (h122 === 0) h122 = 12;
  return String(h122).padStart(2, '0') + ":" + String(mm).padStart(2, '0') + " " + ampm2;
}

function renderToday(data){
  var statusValue=document.getElementById('status-value');
  statusValue.className='status-value';
  var arrivalEl=document.getElementById('arrival-time');
  var departureEl=document.getElementById('departure-time');
  if(data.leave || (data.status && String(data.status).toLowerCase() === 'leave')){
    statusValue.textContent='Leave';
    statusValue.classList.add('done');
    arrivalEl.textContent='-';
    departureEl.textContent='-';
    return;
  }
  if(!data.arrivalTime){
    statusValue.textContent='Not marked';
    arrivalEl.textContent='-';
    departureEl.textContent='-';
    return;
  }
  arrivalEl.textContent=formatTimeToAmPm(data.arrivalTime)||'-';
  departureEl.textContent=formatTimeToAmPm(data.departureTime)||'-';
  // Show the status the backend actually stored (On time / Late). Only very old
  // rows with no status fall back to a neutral label.
  var statusText = data.status ? String(data.status).trim() : '';
  var statusKey = statusText.toLowerCase();
  if(statusKey === 'on time' || statusKey === 'late'){
    statusValue.textContent=(statusKey === 'late' ? 'Late' : 'On time');
    statusValue.classList.add(statusKey === 'late' ? 'late' : 'on-time');
  } else {
    statusValue.textContent='Present';
    statusValue.classList.add('on-time');
  }
  if(data.departureTime) statusValue.classList.add('done');
}


function renderHome() {
  var nameEl = $("home-name");
  if (nameEl) nameEl.textContent = state.teacher.name;
  var dateEl = $("home-date");
  if (dateEl) dateEl.textContent = prettyDate();
  showView("view-home");
  loadToday().catch(function (err) {
    showMessage(err.message, "error");
  });
}

function getPosition() {
  return new Promise(function (resolve, reject) {
    if (!navigator.geolocation) {
      reject(new Error("This phone does not support location services."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      function (pos) {
        resolve({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy || 9999
        });
      },
      function (err) {
        var msg = "Could not get your location.";
        if (err.code === 1) msg = "Location permission was denied. Please allow location access.";
        else if (err.code === 2) msg = "Location is unavailable right now.";
        else if (err.code === 3) msg = "Location request timed out. Try again outdoors.";
        reject(new Error(msg));
      },
      {
        enableHighAccuracy: CONFIG.GPS_HIGH_ACCURACY,
        timeout: CONFIG.GPS_TIMEOUT_MS,
        maximumAge: 0
      }
    );
  });
}

function distanceMetres(lat1, lng1, lat2, lng2) {
  var R = 6371000;
  var toRad = function (d) { return (d * Math.PI) / 180; };
  var dLat = toRad(lat2 - lat1);
  var dLng = toRad(lng2 - lng1);
  var a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function checkLocation(coords) {
  var cfg = state.serverConfig;
  if (!cfg) {
    throw new Error(
      "Could not load the college location from the server. Check your internet connection and try again."
    );
  }
  if (coords.accuracy > cfg.maxAccuracyM) {
    throw new Error(
      "Your GPS reading is too imprecise (" + Math.round(coords.accuracy) +
      " m). Move away from buildings or go outdoors and try again."
    );
  }
  var d = distanceMetres(coords.lat, coords.lng, cfg.lat, cfg.lng);
  if (d > cfg.radiusM) {
    throw new Error(
      "You are about " + Math.round(d) + " m from the college. " +
      "Attendance can only be marked within " + cfg.radiusM + " m of the campus."
    );
  }
  return d;
}

/* ============================================================
 * Face verification (client side).
 *
 * SECURITY NOTE: liveness detection runs on the phone and cannot be trusted
 * by the server. The server only compares the 128-D descriptor against the
 * enrolled template. This is a deterrent and an audit trail, NOT strong
 * authentication and NOT spoof-proof. See DEPLOYMENT.md.
 * ============================================================ */
var FACE = {
  loaded: false,
  loading: null,
  libUrl: "vendor/face-api.js",
  modelUrl: "models"
};

function faceStatus(text) {
  var el = document.getElementById("face-status");
  if (el) el.textContent = text;
}

function showFaceOverlay(show) {
  var el = document.getElementById("face-overlay");
  if (el) el.classList.toggle("hidden", !show);
}

function loadFaceApi() {
  if (FACE.loaded) return Promise.resolve();
  if (FACE.loading) return FACE.loading;
  FACE.loading = new Promise(function (resolve, reject) {
    if (typeof document === "undefined" || !document.createElement) {
      reject(new Error("Face verification is unavailable in this browser."));
      return;
    }
    function fail(message) {
      FACE.loading = null; // allow a later retry to try again
      reject(new Error(message));
    }
    var script = document.createElement("script");
    script.src = FACE.libUrl;
    script.async = true;
    script.onload = function () {
      if (typeof faceapi === "undefined") {
        fail("Face model library failed to initialise (faceapi undefined).");
        return;
      }
      var steps = [
        { name: "tiny_face_detector", load: function () { return faceapi.nets.tinyFaceDetector.loadFromUri(FACE.modelUrl); } },
        { name: "face_landmark_68", load: function () { return faceapi.nets.faceLandmark68Net.loadFromUri(FACE.modelUrl); } },
        { name: "face_recognition", load: function () { return faceapi.nets.faceRecognitionNet.loadFromUri(FACE.modelUrl); } }
      ];
      var i = 0;
      function next() {
        if (i >= steps.length) { FACE.loaded = true; resolve(); return; }
        var step = steps[i];
        faceStatus("Loading face models (" + (i + 1) + "/3: " + step.name + ")...");
        step.load().then(function () { i++; next(); }).catch(function (err) {
          var msg = (err && (err.message || err.toString())) || String(err);
          console.error("Face model load failed:", step.name, err);
          fail("Model load failed (" + (i + 1) + "/3 " + step.name + "): " + msg);
        });
      }
      next();
    };
    script.onerror = function () {
      fail("Face model library could not be loaded from " + FACE.libUrl + ".");
    };
    document.head.appendChild(script);
  });
  return FACE.loading;
}

function createStableFaceCapture() {
  var STABLE_FRAMES_REQUIRED = 3;
  var stableCount = 0;
  return {
    observe: function (faceCount) {
      if (faceCount === 1) { stableCount++; } else { stableCount = 0; }
      return { stableCount: stableCount, ready: stableCount >= STABLE_FRAMES_REQUIRED, required: STABLE_FRAMES_REQUIRED };
    },
    reset: function () { stableCount = 0; },
    required: STABLE_FRAMES_REQUIRED
  };
}

// Rejects a capture when the detected face moved or changed size noticeably.
function isFaceBoxStable_(a, b) {
  if (!a || !b) return true;
  var aw = Math.max(1, a.width);
  var ah = Math.max(1, a.height);
  var maxDim = Math.max(aw, ah);
  var ax = a.x + a.width / 2;
  var ay = a.y + a.height / 2;
  var bx = b.x + b.width / 2;
  var by = b.y + b.height / 2;
  if (Math.abs(bx - ax) > maxDim * 0.10) return false;
  if (Math.abs(by - ay) > maxDim * 0.10) return false;
  if (Math.abs(b.width - a.width) / aw > 0.20) return false;
  if (Math.abs(b.height - a.height) / ah > 0.20) return false;
  return true;
}

function captureFaceDescriptor(video, session) {
  return new Promise(function (resolve, reject) {
    var start = Date.now();
    var stability = createStableFaceCapture();
    var options = new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 });
    var settled = false;
    var watchdog = null;
    // After a face has been seen in consecutive frames, keep it steady for a
    // short hold before clicking the still. This stops a brief pass-by from
    // being enrolled or matched.
    var HOLD_STILL_MS = 1500;
    var holdStart = 0;
    var lastBox = null;

    function stop(err, descriptor) {
      if (settled) return;
      settled = true;
      if (watchdog) clearTimeout(watchdog);
      if (err) reject(err); else resolve(descriptor);
    }

    // A watchdog guarantees the overlay can never stay stuck on
    // "Capturing face..." if an inference call never settles.
    watchdog = setTimeout(function () {
      stop(new Error("Face capture timed out. Please try again in a brighter place."));
    }, 25000);

    function withTimeout(promise, ms, message) {
      return new Promise(function (resolve, reject) {
        var t = setTimeout(function () { reject(new Error(message)); }, ms);
        promise.then(function (v) {
          clearTimeout(t);
          resolve(v);
        }, function (e) {
          clearTimeout(t);
          reject(e);
        });
      });
    }

    // Take a still picture of the current video frame. The face is read from
    // this picture (the "click"), not from the moving live stream, so the
    // descriptor reflects exactly the frame the teacher held still for.
    function snapshot() {
      try {
        var canvas = document.createElement("canvas");
        canvas.width = video.videoWidth || 0;
        canvas.height = video.videoHeight || 0;
        if (!canvas.width || !canvas.height) return null;
        var ctx = canvas.getContext("2d");
        if (!ctx) return null;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        return canvas;
      } catch (e) {
        return null;
      }
    }

    function tick() {
      if (settled) return;
      if (session.done) {
        stop(new Error("Face verification cancelled."));
        return;
      }
      if (Date.now() - start > 20000) {
        stop(new Error("Face verification timed out. Please try again."));
        return;
      }
      if (!video.videoWidth || !video.videoHeight || video.readyState < 2) {
        faceStatus("Starting camera...");
        setTimeout(tick, 150);
        return;
      }
      faceapi.detectAllFaces(video, options).withFaceLandmarks()
        .then(function (results) {
          if (settled) return;
          if (!results || results.length === 0) {
            faceStatus("No face detected. Move closer and face the camera.");
            stability.reset();
            holdStart = 0;
            lastBox = null;
            setTimeout(tick, 150);
            return;
          }
          if (results.length > 1) {
            faceStatus("Multiple faces detected. Only you should be visible.");
            stability.reset();
            holdStart = 0;
            lastBox = null;
            setTimeout(tick, 150);
            return;
          }
          var stable = stability.observe(1);
          var box = results[0].detection && results[0].detection.box ? results[0].detection.box : null;
          if (!stable.ready) {
            holdStart = 0;
            lastBox = box;
            faceStatus("Detecting face... hold still (" + stable.stableCount + "/" + stable.required + ")");
            setTimeout(tick, 150);
            return;
          }
          if (box && lastBox && !isFaceBoxStable_(lastBox, box)) {
            stability.reset();
            holdStart = 0;
            lastBox = box;
            faceStatus("Face moved. Hold still and look at the camera.");
            setTimeout(tick, 150);
            return;
          }
          lastBox = box;
          if (!holdStart) holdStart = Date.now();
          var holdRemaining = HOLD_STILL_MS - (Date.now() - holdStart);
          if (holdRemaining > 0) {
            faceStatus("Hold still... " + Math.ceil(holdRemaining / 1000) + "s");
            setTimeout(tick, 150);
            return;
          }
          faceStatus("Capturing face...");
          // Click the picture, then read exactly one face from that still image.
          var frame = snapshot();
          if (!frame) {
            faceStatus("Camera frame not ready. Hold still...");
            stability.reset();
            holdStart = 0;
            lastBox = null;
            setTimeout(tick, 150);
            return;
          }
          withTimeout(faceapi.detectAllFaces(frame, options).withFaceLandmarks().withFaceDescriptors(), 8000, "Face capture timed out while reading the photo.")
            .then(function (singles) {
              if (settled) return;
              if (!singles || singles.length === 0) {
                faceStatus("Face lost. Hold still.");
                stability.reset();
                holdStart = 0;
                lastBox = null;
                setTimeout(tick, 150);
                return;
              }
              if (singles.length > 1) {
                faceStatus("Multiple faces detected. Only you should be visible.");
                stability.reset();
                holdStart = 0;
                lastBox = null;
                setTimeout(tick, 150);
                return;
              }
              if (!singles[0].descriptor) {
                faceStatus("Could not read your face. Hold still and improve lighting.");
                stability.reset();
                holdStart = 0;
                lastBox = null;
                setTimeout(tick, 200);
                return;
              }
              stop(null, Array.prototype.slice.call(singles[0].descriptor));
            })
            .catch(function (err) {
              if (settled) return;
              var msg = (err && (err.message || err.toString())) || String(err);
              console.error("Face capture error:", err);
              if (/timed out/i.test(msg)) {
                stop(new Error("Face capture timed out. Please try again in a brighter place."));
                return;
              }
              faceStatus("Could not capture your face (" + msg + "). Hold still and retry.");
              stability.reset();
              holdStart = 0;
              lastBox = null;
              setTimeout(tick, 400);
            });
        })
        .catch(function (err) {
          if (settled) return;
          var msg = (err && (err.message || err.toString())) || String(err);
          console.error("Face detect error:", err);
          faceStatus("Model error: " + msg);
          stability.reset();
          holdStart = 0;
          lastBox = null;
          setTimeout(tick, 800);
        });
    }
    tick();
  });
}

function openFaceCamera() {
  return new Promise(function (resolve, reject) {
    if (typeof navigator === "undefined" || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      reject(new Error("This browser cannot access the camera."));
      return;
    }
    var video = document.getElementById("face-video");
    if (!video) {
      reject(new Error("Camera view is not available."));
      return;
    }
    var session = { done: false };
    var stream = null;

    function cleanup() {
      if (stream) {
        stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* ignore */ } });
      }
      try { video.pause(); } catch (e) { /* ignore */ }
      video.srcObject = null;
      showFaceOverlay(false);
    }
    function finish(err, descriptor) {
      if (session.done) return;
      session.done = true;
      cleanup();
      if (err) reject(err); else resolve(descriptor);
    }

    var cancel = document.getElementById("face-retry");
    if (cancel) cancel.onclick = function () { finish(new Error("Face verification cancelled.")); };

    showFaceOverlay(true);
    faceStatus("Camera ready");
    navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false
    }).then(function (s) {
      stream = s;
      video.srcObject = s;
      return video.play();
    }).then(function () {
      faceStatus("Look at the camera");
      return captureFaceDescriptor(video, session);
    }).then(function (descriptor) {
      finish(null, descriptor);
    }).catch(function (err) {
      var msg = "Could not open the camera.";
      if (err && (err.name === "NotAllowedError" || err.name === "SecurityError")) {
        msg = "Camera permission was denied. Please allow camera access and retry.";
      } else if (err && err.name === "NotFoundError") {
        msg = "No camera was found on this device.";
      } else if (err && err.message) {
        msg = err.message;
      }
      finish(new Error(msg));
    });
  });
}

function verifyFace() {
  return loadFaceApi().then(openFaceCamera);
}

// Wi-Fi verification is done by a gateway, not the browser. The browser only
// fetches a short-lived, teacher-bound token from the gateway (a Cloudflare
// Worker). The gateway reads the real connecting public IP and only issues a
// token when that IP is on the college allowlist; Apps Script then verifies the
// token's HMAC server-side. The browser never proves its own SSID/IP/MAC.
function verifyCollegeWifi(cfg, teacherId) {
  if (!cfg || !cfg.requireWifi) return Promise.resolve(null);
  if (!CONFIG.WIFI_VERIFIER_URL) {
    return Promise.reject(new Error("College Wi-Fi verification is not configured yet."));
  }
  var id = teacherId || (state.teacher && state.teacher.teacherId) || "";
  if (!id) return Promise.reject(new Error("Teacher ID is required for Wi-Fi verification."));
  var sep = CONFIG.WIFI_VERIFIER_URL.indexOf("?") >= 0 ? "&" : "?";
  var url = CONFIG.WIFI_VERIFIER_URL + sep + "teacherId=" + encodeURIComponent(id);
  return fetch(url, { method: "GET", cache: "no-store", credentials: "omit" })
    .then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (!res.ok || !data || data.ok !== true || !data.token) {
          var msg = (data && data.error) || "Please connect to RGMCE College Wi-Fi to mark your attendance.";
          throw new Error(msg);
        }
        return data.token;
      });
    });
}

function markAttendance(type) {
  if (state.busy || !state.teacher) return;
  if (type === "departure") {
    if (!confirm("Are you sure you want to check out now?")) {
      return;
    }
  } else if (type === "arrival") {
    if (!confirm("Are you sure you want to check in now?")) {
      return;
    }
  }
  state.busy = true;
  updateActionButtons(state.todayData);
  showMessage("Preparing verification...", "info");

  // Always refresh before marking so a change to REQUIRE_FACE or the match
  // threshold takes effect without the teacher reloading the page.
  loadServerConfig(true)
    .then(function (cfg) {
      if (cfg.requireFace && cfg.faceConfigValid === false) {
        throw new Error("Face verification is misconfigured on the server. Please contact the administrator.");
      }
      if (!cfg.requireFace) return { cfg: cfg, descriptor: null };
      showMessage("Verifying your face...", "info");
      return verifyFace().then(function (descriptor) {
        return { cfg: cfg, descriptor: descriptor };
      });
    })
    .then(function (ctx) {
      if (!ctx.cfg.requireWifi) return ctx;
      showMessage("Checking college Wi-Fi...", "info");
      return verifyCollegeWifi(ctx.cfg, state.teacher.teacherId).then(function (token) {
        ctx.wifiToken = token;
        return ctx;
      });
    })
    .then(function (ctx) {
      showMessage("Getting your location...", "info");
      return getPosition().then(function (coords) {
        checkLocation(coords);
        var payload = {
          action: "mark",
          teacherId: state.teacher.teacherId,
          type: type,
          lat: coords.lat,
          lng: coords.lng,
          accuracy: coords.accuracy
        };
        if (ctx.descriptor) payload.descriptor = ctx.descriptor;
        if (ctx.wifiToken) payload.wifiToken = ctx.wifiToken;
        return callBackend(payload);
      });
    })
    .then(function (data) {
      var label = type === "arrival" ? "Check-in" : "Check-out";
      showMessage(label + " recorded at " + formatTimeToAmPm(data.time) + ".", "success");
      return loadToday();
    })
    .catch(function (err) {
      showMessage(err.message, "error");
      return null;
    })
    .then(function () {
      state.busy = false;
      updateActionButtons(state.todayData);
    });
}

function markLeave() {
  if (state.busy || !state.teacher) return;
  if (!confirm("Are you sure you want to mark leave for today?")) return;
  state.busy = true;
  updateActionButtons(state.todayData);
  callBackend({ action: "leave", teacherId: state.teacher.teacherId })
    .then(function (data) {
      showMessage("Leave recorded at " + formatTimeToAmPm(data.time) + ".", "success");
      return loadToday();
    })
    .catch(function (err) {
      showMessage(err.message, "error");
      return null;
    })
    .then(function () {
      state.busy = false;
      updateActionButtons(state.todayData);
    });
}

function isLocalTestMode() {
  return LOCAL_TEST_MODE === true;
}

function renderLocalTestMode() {
  var panel = $("local-test-panel");
  if (!panel) return;
  panel.classList.toggle("hidden", !isLocalTestMode());
  var note = $("local-test-note");
  if (note) note.textContent = "LOCAL TEST MODE (localhost ?localTest=1): face match test only. No Attendance/Leaves records are written.";
}

function formatDistance(value) {
  if (typeof value !== "number" || !isFinite(value)) return "-";
  return value.toFixed(4);
}

function runFaceMatchTest() {
  if (!isLocalTestMode() || state.busy || !state.teacher) return;
  state.busy = true;
  updateActionButtons(state.todayData);
  var resultEl = $("face-test-result");
  if (resultEl) resultEl.textContent = "Capturing face for local test...";
  showMessage("Local test: capturing face...", "info");

  verifyFace()
    .then(function (descriptor) {
      showMessage("Local test: checking registered template...", "info");
      return callBackend({
        action: "testFaceMatch",
        teacherId: state.teacher.teacherId,
        descriptor: descriptor
      });
    })
    .then(function (data) {
      var distance = formatDistance(data.distance);
      var threshold = formatDistance(data.threshold);
      var text = (data.result || (data.match ? "MATCH" : "NO_MATCH")) +
        " (distance " + distance + ", threshold " + threshold + "). No attendance was written.";
      if (resultEl) resultEl.textContent = text;
      showMessage(text, data.match ? "success" : "error");
      return data;
    })
    .catch(function (err) {
      var text = "Face test error: " + (err && err.message ? err.message : String(err));
      if (resultEl) resultEl.textContent = text;
      showMessage(text, "error");
      return null;
    })
    .then(function () {
      state.busy = false;
      updateActionButtons(state.todayData);
    });
}

function enterTeacher(teacher, persist) {
  state.teacher = teacher;
  state.pendingTeacher = null;
  if (persist) {
    try {
      localStorage.setItem(CONFIG.STORAGE_KEY, teacher.teacherId);
    } catch (e) { /* storage may be blocked */ }
  }
  // Ensure teacherId not displayed anywhere - only internally stored
  renderHome();
  startClockWatcher();
}

function resetToIdEntry() {
  state.teacher = null;
  state.pendingTeacher = null;
  try {
    localStorage.removeItem(CONFIG.STORAGE_KEY);
  } catch (e) { /* ignore */ }
  $("teacher-id-input").value = "";
  showView("view-id");
}

function showFatal(err) {
  $("error-text").textContent = err.message || String(err);
  showView("view-error");
}

function init() {
  $("id-form").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var raw = $("teacher-id-input").value.trim().toUpperCase();
    if (!raw) return;
    $("id-submit").disabled = true;
    identify(raw)
      .then(function (teacher) {
        state.pendingTeacher = teacher;
        $("confirm-name").textContent = teacher.name;
        showView("view-confirm");
      })
      .catch(function (err) {
        showMessage(err.message, "error");
      })
      .then(function () {
        $("id-submit").disabled = false;
      });
  });

  $("confirm-yes").addEventListener("click", function () {
    if (state.pendingTeacher) enterTeacher(state.pendingTeacher, true);
  });

  $("confirm-no").addEventListener("click", function () {
    state.pendingTeacher = null;
    $("teacher-id-input").value = "";
    showView("view-id");
  });

  $("btn-arrival").addEventListener("click", function () { markAttendance("arrival"); });
  $("btn-departure").addEventListener("click", function () {
    markAttendance("departure");
  });
  var btnLeave = $("btn-leave");
  if (btnLeave) {
    btnLeave.onclick = null;
    btnLeave.addEventListener("click", function () { markLeave(); });
  }
  var btnFaceTest = $("btn-face-test");
  if (btnFaceTest) {
    btnFaceTest.onclick = null;
    btnFaceTest.addEventListener("click", function () { runFaceMatchTest(); });
  }

  var btnChange = $("btn-change");
  if (btnChange) {
    btnChange.addEventListener("click", function () {
      if (confirm("Forget this Teacher ID on this phone?")) resetToIdEntry();
    });
  }

  $("btn-retry").addEventListener("click", function () { boot(); });

  boot();
}

function boot() {
  showView("view-loading");
  $("loading-text").textContent = "Loading...";
  renderLocalTestMode();

  if (!CONFIG.ENDPOINT) {
    showFatal(new Error(
      "This app is not connected yet. The owner must paste the Google Apps Script Web App URL into the ENDPOINT setting in app.js."
    ));
    return;
  }

  // Load the college location up front. If it fails the GPS based buttons
  // stay disabled instead of guessing a position.
  loadServerConfig()
    .catch(function () { /* the reason is kept in state.configError */ })
    .then(function () {
      updateActionButtons(state.todayData);
    });

  var saved = null;
  try {
    saved = localStorage.getItem(CONFIG.STORAGE_KEY);
  } catch (e) { /* ignore */ }

  if (!saved) {
    showView("view-id");
    return;
  }

  $("loading-text").textContent = "Checking your saved Teacher ID...";
  identify(saved)
    .then(function (teacher) {
      enterTeacher(teacher, false);
    })
    .catch(function (err) {
      try {
        localStorage.removeItem(CONFIG.STORAGE_KEY);
      } catch (e) { /* ignore */ }
      showView("view-id");
      showMessage("Saved Teacher ID was not accepted: " + err.message, "error");
    });
}

document.addEventListener("DOMContentLoaded", init);

function setActionNote(text){
  var el=document.getElementById('action-note');
  if(el) el.textContent=text||'';
}

function setWindowStatus(open){
  var el=document.getElementById('window-status');
  if(el) el.textContent=open?'Open now':'Closed';
}

function updateActionButtons(data){
  var btnArr=document.getElementById('btn-arrival');
  var btnDep=document.getElementById('btn-departure');
  var btnLeave=document.getElementById('btn-leave');
  if(!btnArr||!btnDep||!btnLeave)return;
  if (state.busy) {
    btnArr.disabled = true;
    btnDep.disabled = true;
    btnLeave.disabled = true;
    return;
  }
  var d=data||{};
  var open=isAttendanceOpenNow(d);
  var hasArrival=!!(d.arrivalTime&&String(d.arrivalTime).trim());
  var hasDeparture=!!(d.departureTime&&String(d.departureTime).trim());
  var locationKnown=!state.configError;
  var note='';
  setWindowStatus(open);
  if(d.leave){
    btnArr.disabled=true;btnDep.disabled=true;btnLeave.disabled=true;
    note='Leave is recorded for today. Attendance is closed.';
  } else if(hasArrival&&hasDeparture){
    btnArr.disabled=true;btnDep.disabled=true;btnLeave.disabled=true;
    note='Attendance is complete for today.';
  } else if(hasArrival&&!hasDeparture){
    btnArr.disabled=true;btnLeave.disabled=true;btnDep.disabled=!open||!locationKnown;
    if(!open) note='Attendance is open between 8:00 AM and 3:00 PM IST.';
    else if(!locationKnown) note='Campus location is unavailable. Check Out is disabled; Leave still works.';
    else note='Mark Departure before 3:00 PM.';
  } else {
    btnArr.disabled=!open||!locationKnown;btnDep.disabled=true;btnLeave.disabled=!open;
    if(!open) note='Attendance is open between 8:00 AM and 3:00 PM IST.';
    else if(!locationKnown) note='Campus location is unavailable. Check In is disabled; Leave still works.';
    else note='Mark Arrival to begin today\'s attendance.';
  }
  setActionNote(note);
}

function attendanceOpenFallback(){
  var now=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Kolkata'}));
  var total=now.getHours()*60+now.getMinutes();
  return total>=CONFIG.WINDOW_START_MINUTES&&total<CONFIG.WINDOW_END_MINUTES;
}
