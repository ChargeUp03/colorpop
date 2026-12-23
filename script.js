// ---- Tweak these ----
const SETTINGS = {
  // Requested camera size. Lower these if the preview stutters.
  cameraWidth: 4032,
  cameraHeight: 3024,

  // Hue ranges to keep, in degrees: [start, end]
  red:   [-28, 68],     // red, orange, yellow
  green: [50, 200],
  blue:  [174, 318],    // sky blue, blue, purple
  hueSoftness: 10,           // degrees of fade at each edge

  // Which reds survive (0 to 1). Raise to drop more.
  redMinSaturation: 0.50,
  redMinBrightness: 0.2,
  orangeMinSaturation: 0.76, // skin and tan tones
  orangeMinBrightness: 0.48, // browns
  yellowMinSaturation: 0.55,
  greenMinSaturation: 0.30,
  blueMinSaturation: 0.12,   // low, so pale sky counts
  fade: 0.12,                // softness of the cutoffs above

  // How kept colors look
  redTargetHue: 24,          // vibrant orange (lower = redder)
  greenTargetHue: 120,
  blueTargetHue: 218,
  redVividness: 0.95,
  redLift: 1.25,             // brightness of kept reds
  coolVividness: 0.9,        // saturation of greens and blues
  coolLift: 1.15,            // brightness of greens and blues
  contrast: 1.15,
  vignette: 0.75          // 0 = none, 1 = black corners
};

const GRIDS = {
  'Off': '',
  'Thirds': 'M33.33 0V100M66.67 0V100M0 33.33H100M0 66.67H100',
  '4 × 4': 'M25 0V100M50 0V100M75 0V100M0 25H100M0 50H100M0 75H100',
  'Golden ratio': 'M38.2 0V100M61.8 0V100M0 38.2H100M0 61.8H100',
  'Center cross': 'M50 42V58M42 50H58',
  'Diagonals': 'M0 0L100 100M100 0L0 100'
};

// Width divided by height. 0 keeps the whole frame.
const RATIOS = {
  '4:3': 0,
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '1:1': 1
};

const $ = id => document.getElementById(id);
const video = $('video');
const canvas = $('view');
const gl = canvas.getContext('webgl', { preserveDrawingBuffer: true });
const keep = [1, 0, 0];
let zoom = 1;
let videoMode = false;
let recorder = null;
let savedFile = null;

const vertexSource = `
  attribute vec2 position;
  uniform vec2 crop;
  varying vec2 uv, screen;
  void main() {
    screen = vec2(position.x * 0.5 + 0.5, 0.5 - position.y * 0.5);
    uv = (screen - 0.5) * crop + 0.5;
    gl_Position = vec4(position, 0.0, 1.0);
  }`;

const fragmentSource = `
  precision mediump float;
  varying vec2 uv, screen;
  uniform sampler2D image;
  uniform vec3 keep;
  uniform vec2 redRange, greenRange, blueRange;
  uniform float soft, redMinSat, redMinBright, orangeMinSat, orangeMinBright;
  uniform float yellowMinSat, greenMinSat, blueMinSat, fade;
  uniform float redHue, greenHue, blueHue, redVivid, redLift;
  uniform float coolVivid, coolLift, contrast, vignette;

  // Full-strength color for a hue in degrees
  vec3 pure(float h) {
    return clamp(abs(mod(h / 60.0 + vec3(0.0, 4.0, 2.0), 6.0) - 3.0) - 1.0,
                 0.0, 1.0);
  }

  // Repaint in one hue, keeping the original light and shade
  vec3 paint(float h, float vivid, float light) {
    return min(1.0, light) * mix(vec3(1.0), pure(h), vivid);
  }

  float band(float hue, vec2 range) {
    float middle = (range.x + range.y) * 0.5;
    float half_ = (range.y - range.x) * 0.5;
    float distance_ = abs(mod(hue - middle + 180.0, 360.0) - 180.0);
    return 1.0 - smoothstep(half_ - soft, half_ + soft, distance_);
  }

  void main() {
    vec3 c = texture2D(image, uv).rgb;
    float high = max(c.r, max(c.g, c.b));
    float low = min(c.r, min(c.g, c.b));
    float d = high - low;
    float hue = 0.0;
    if (d > 0.0) {
      if (high == c.r) hue = mod((c.g - c.b) / d, 6.0);
      else if (high == c.g) hue = (c.b - c.r) / d + 2.0;
      else hue = (c.r - c.g) / d + 4.0;
      hue *= 60.0;
    }
    float sat = high > 0.0 ? d / high : 0.0;

    // 0 for true reds, 1 for orange hues, where skin and browns sit
    float signedHue = mod(hue + 180.0, 360.0) - 180.0;
    float orange = smoothstep(6.0, 22.0, signedHue);
    float minSat = mix(redMinSat, orangeMinSat, orange);
    minSat = mix(minSat, yellowMinSat, smoothstep(40.0, 52.0, signedHue));
    float minBright = mix(redMinBright, orangeMinBright, orange);

    float red = band(hue, redRange) * keep.r
      * smoothstep(minSat, minSat + fade, sat)
      * smoothstep(minBright, minBright + fade, high);
    float green = band(hue, greenRange) * keep.g
      * smoothstep(greenMinSat, greenMinSat + fade, sat)
      * smoothstep(0.08, 0.2, high);
    float blue = band(hue, blueRange) * keep.b
      * smoothstep(blueMinSat, blueMinSat + fade, sat)
      * smoothstep(0.08, 0.2, high);

    float gray = dot(c, vec3(0.299, 0.587, 0.114));
    vec3 result = vec3(gray);
    result = mix(result, paint(greenHue, coolVivid, high * coolLift), green);
    result = mix(result, paint(blueHue, coolVivid, high * coolLift), blue);
    result = mix(result, paint(redHue, redVivid, high * redLift), red);
    result = (result - 0.5) * contrast + 0.5;

    float edge = smoothstep(0.25, 0.72, distance(screen, vec2(0.5)));
    result *= 1.0 - edge * vignette;
    gl_FragColor = vec4(clamp(result, 0.0, 1.0), 1.0);
  }`;

function setupShader() {
  const program = gl.createProgram();
  [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]]
    .forEach(([type, source]) => {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    });
  gl.linkProgram(program);
  gl.useProgram(program);

  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'position');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const at = name => gl.getUniformLocation(program, name);
  gl.uniform2fv(at('redRange'), SETTINGS.red);
  gl.uniform2fv(at('greenRange'), SETTINGS.green);
  gl.uniform2fv(at('blueRange'), SETTINGS.blue);
  gl.uniform1f(at('soft'), SETTINGS.hueSoftness);
  const numbers = {
    redMinSat: 'redMinSaturation',
    redMinBright: 'redMinBrightness',
    orangeMinSat: 'orangeMinSaturation',
    orangeMinBright: 'orangeMinBrightness',
    yellowMinSat: 'yellowMinSaturation',
    greenMinSat: 'greenMinSaturation',
    blueMinSat: 'blueMinSaturation',
    fade: 'fade',
    redHue: 'redTargetHue',
    greenHue: 'greenTargetHue',
    blueHue: 'blueTargetHue',
    redVivid: 'redVividness',
    redLift: 'redLift',
    coolVivid: 'coolVividness',
    coolLift: 'coolLift'
  };
  Object.entries(numbers).forEach(([uniform, setting]) => {
    gl.uniform1f(at(uniform), SETTINGS[setting]);
  });
  gl.uniform1f(at('contrast'), SETTINGS.contrast);
  gl.uniform1f(at('vignette'), SETTINGS.vignette);
  return { keep: at('keep'), crop: at('crop') };
}

const locations = setupShader();
let ratio = '4:3';
let cameraId = '';
let request = 0;

function fit() {
  if (!video.videoWidth) return;
  const stage = $('stage');
  const scale = Math.min(stage.clientWidth / canvas.width,
                         stage.clientHeight / canvas.height);
  $('frame').style.width = canvas.width * scale + 'px';
  $('frame').style.height = canvas.height * scale + 'px';
}

function draw() {
  if (video.readyState < 2) return;
  // Crop the center of the camera frame to the chosen shape
  const full = video.videoWidth / video.videoHeight;
  const wanted = RATIOS[ratio] || full;
  const crop = [Math.min(1, wanted / full) / zoom, Math.min(1, full / wanted) / zoom];
  const width = Math.round(video.videoWidth * crop[0]);
  const height = Math.round(video.videoHeight * crop[1]);
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    gl.viewport(0, 0, width, height);
    fit();
  }
  gl.uniform2fv(locations.crop, crop);
  gl.uniform3fv(locations.keep, keep);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, video);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function loop() {
  draw();
  requestAnimationFrame(loop);
}

async function startCamera() {
  const current = ++request;
  if (video.srcObject) video.srcObject.getTracks().forEach(t => t.stop());
  // Video records at a smaller size so it stays smooth
  const size = {
    width: { ideal: videoMode ? 1920 : SETTINGS.cameraWidth },
    height: { ideal: videoMode ? 1440 : SETTINGS.cameraHeight }
  };
  const open = source => navigator.mediaDevices.getUserMedia({
    audio: false,
    video: { ...size, ...source }
  });
  try {
    let stream;
    try {
      stream = await open(cameraId
        ? { deviceId: { exact: cameraId } }
        : { facingMode: 'environment' });
    } catch (error) {
      if (!cameraId) throw error;
      stream = await open({ facingMode: 'environment' });
    }
    // A newer camera choice was made while this one was opening
    if (current !== request) {
      stream.getTracks().forEach(t => t.stop());
      return;
    }
    video.srcObject = stream;
    await video.play();
    $('message').textContent = '';
    listCameras();
  } catch (error) {
    if (current !== request) return;
    $('message').textContent =
      'Camera unavailable. Open this page over https and allow camera access.';
  }
}

// One button per camera. Names appear once camera access is allowed.
async function listCameras() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const track = video.srcObject && video.srcObject.getVideoTracks()[0];
  const active = track && track.getSettings().deviceId;
  $('cameraMenu').replaceChildren(...devices
    .filter(device => device.kind === 'videoinput')
    .map((device, i) => {
      const button = document.createElement('button');
      button.textContent = device.label || 'Camera ' + (i + 1);
      button.setAttribute('aria-pressed', device.deviceId === active);
      button.onclick = () => {
        cameraId = device.deviceId;
        try { localStorage.setItem('colorPopCamera', cameraId); } catch (e) {}
        showMenu();
        startCamera();
      };
      return button;
    }));
}

function toast(text, time) {
  clearTimeout(toast.timer);
  $('toast').textContent = text;
  $('toast').hidden = !text;
  if (time) toast.timer = setTimeout(() => toast(''), time);
}

function showSaved() {
  const isVideo = savedFile.type.startsWith('video');
  const url = URL.createObjectURL(savedFile);
  $('savedImage').hidden = isVideo;
  $('savedVideo').hidden = !isVideo;
  $(isVideo ? 'savedVideo' : 'savedImage').src = url;
  $('saved').hidden = false;
}

function save(file) {
  savedFile = file;
  if (!(navigator.canShare && navigator.canShare({ files: [file] }))) {
    showSaved();
    return;
  }
  const action = file.type.startsWith('video') ? 'Save Video' : 'Save Image';
  toast('Tap ' + action + ' to add it to Photos');
  navigator.share({ files: [file] })
    .then(() => toast(''))
    .catch(error => {
      toast('');
      if (error.name !== 'AbortError') showSaved();
    });
}

function takePhoto() {
  if (video.readyState < 2) return;
  draw();
  // Built synchronously so iOS still allows the share sheet to open
  const data = canvas.toDataURL('image/jpeg', 0.95);
  const bytes = Uint8Array.from(atob(data.split(',')[1]), c => c.charCodeAt(0));
  save(new File([bytes], 'color-pop-' + Date.now() + '.jpg', { type: 'image/jpeg' }));
}

async function toggleRecording() {
  if (recorder) {
    if (recorder.state === 'recording') recorder.stop();
    return;
  }
  if (video.readyState < 2) return;
  if (!window.MediaRecorder || !canvas.captureStream) {
    toast('This browser cannot record video', 3000);
    return;
  }
  recorder = {};  // blocks a second tap while the microphone opens
  let audio = [];
  try {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    audio = mic.getAudioTracks();
  } catch (error) {
    toast('Recording without sound', 2000);
  }
  const stream = new MediaStream([...canvas.captureStream(30).getVideoTracks(), ...audio]);
  const type = MediaRecorder.isTypeSupported('video/mp4') ? 'video/mp4' : 'video/webm';
  const chunks = [];
  recorder = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 10000000 });
  recorder.ondataavailable = event => chunks.push(event.data);
  recorder.onstop = () => {
    stream.getTracks().forEach(t => t.stop());
    recorder = null;
    document.body.classList.remove('recording');
    const extension = type.split('/')[1];
    save(new File(chunks, 'color-pop-' + Date.now() + '.' + extension, { type }));
  };
  recorder.start();
  document.body.classList.add('recording');
  showMenu();
}

function setZoom(value) {
  zoom = Math.min(5, Math.max(1, value));
  $('zoom').value = zoom;
  $('zoomLabel').textContent = zoom.toFixed(1) + '×';
}

function setBlur(on) {
  document.body.classList.toggle('no-blur', !on);
  $('blurButton').setAttribute('aria-pressed', on);
  try { localStorage.setItem('colorPopBlur', on ? 'on' : 'off'); } catch (e) {}
}

function showMenu(id) {
  ['settings', 'color', 'camera'].forEach(name => {
    const open = name === id && $(name + 'Menu').hidden;
    $(name + 'Menu').hidden = !open;
    $(name + 'Button').setAttribute('aria-expanded', open);
  });
}

function chooseGrid(name) {
  $('gridPath').setAttribute('d', GRIDS[name]);
  [...$('gridMenu').children].forEach(button => {
    button.setAttribute('aria-pressed', button.textContent === name);
  });
  try { localStorage.setItem('colorPopGrid', name); } catch (e) {}
}

Object.keys(GRIDS).forEach(name => {
  const button = document.createElement('button');
  button.textContent = name;
  button.onclick = () => chooseGrid(name);
  $('gridMenu').append(button);
});

let savedGrid = 'Thirds';
try { savedGrid = localStorage.getItem('colorPopGrid') || savedGrid; } catch (e) {}
chooseGrid(savedGrid in GRIDS ? savedGrid : 'Thirds');

function chooseRatio(name) {
  ratio = name;
  [...$('ratioMenu').children].forEach(button => {
    button.setAttribute('aria-pressed', button.textContent === name);
  });
  try { localStorage.setItem('colorPopRatio', name); } catch (e) {}
}

Object.keys(RATIOS).forEach(name => {
  const button = document.createElement('button');
  button.textContent = name;
  button.onclick = () => chooseRatio(name);
  $('ratioMenu').append(button);
});

let savedRatio = '4:3';
try {
  savedRatio = localStorage.getItem('colorPopRatio') || savedRatio;
  cameraId = localStorage.getItem('colorPopCamera') || '';
} catch (e) {}
chooseRatio(savedRatio in RATIOS ? savedRatio : '4:3');

document.querySelectorAll('[data-channel]').forEach(button => {
  button.onclick = () => {
    const i = Number(button.dataset.channel);
    keep[i] = keep[i] ? 0 : 1;
    button.setAttribute('aria-pressed', keep[i] === 1);
  };
});

$('settingsButton').onclick = () => showMenu('settings');
$('colorButton').onclick = () => showMenu('color');
$('cameraButton').onclick = () => showMenu('camera');
$('stage').onclick = () => showMenu();
$('shutter').onclick = () => videoMode ? toggleRecording() : takePhoto();
$('shareSaved').onclick = () => save(savedFile);
$('blurButton').onclick = () => setBlur(document.body.classList.contains('no-blur'));
try { setBlur(localStorage.getItem('colorPopBlur') !== 'off'); } catch (e) {}

$('modeButton').onclick = () => {
  videoMode = !videoMode;
  document.body.classList.toggle('video', videoMode);
  $('modeButton').setAttribute('aria-label', videoMode ? 'Switch to photo' : 'Switch to video');
  $('modeButton').querySelector('path').setAttribute('d', videoMode
    ? 'M4 8h3l2-2h6l2 2h3v11H4zM12 16a3 3 0 100-6 3 3 0 000 6'
    : 'M3 7h12v10H3zM15 11l6-3v8l-6-3');
  toast(videoMode ? 'Video' : 'Photo', 1200);
  showMenu();
  startCamera();
};

// Zoom: slider, pinch or trackpad scroll
$('zoom').oninput = () => setZoom(Number($('zoom').value));
let pinch = 0;
const spread = touches => Math.hypot(
  touches[0].clientX - touches[1].clientX,
  touches[0].clientY - touches[1].clientY);
$('stage').addEventListener('touchmove', event => {
  if (event.touches.length !== 2) return;
  const distance = spread(event.touches);
  if (pinch) setZoom(zoom * distance / pinch);
  pinch = distance;
});
$('stage').addEventListener('touchend', () => { pinch = 0; });
$('stage').addEventListener('wheel', event => {
  event.preventDefault();
  setZoom(zoom - event.deltaY * 0.01);
}, { passive: false });
$('closeSaved').onclick = () => {
  $('savedVideo').pause();
  $('saved').hidden = true;
};
video.onresize = fit;
window.addEventListener('resize', fit);
if (navigator.mediaDevices) {
  navigator.mediaDevices.addEventListener('devicechange', listCameras);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (recorder && recorder.state === 'recording') recorder.stop();
  } else if (!recorder) {
    startCamera();
  }
});

startCamera();
loop();