/**
 * PestGuard IOT Monitor - Dashboard Controller
 * Mengatur Navigasi Sidebar, Rekap Harian Sensor, Polling ESP32-S3, Chart.js, dan Live Stream OV3660
 */

// ---------------------------------------------------------------------------
// 1. STATE GLOBAL APLIKASI
// ---------------------------------------------------------------------------
// Migrasi otomatis IP default lama (192.168.18.55) ke IP Arduino UNO Q (192.168.18.63)
if (localStorage.getItem('pestguard_esp32_ip') === '192.168.18.55') {
  localStorage.setItem('pestguard_esp32_ip', '192.168.18.63');
}
if (localStorage.getItem('aquasense_esp32_ip') === '192.168.18.55') {
  localStorage.setItem('aquasense_esp32_ip', '192.168.18.63');
}

const appState = {
  // Target IP Arduino UNO Q / ESP32 (Default ke 192.168.18.63)
  espIp: localStorage.getItem('pestguard_esp32_ip') || localStorage.getItem('aquasense_esp32_ip') || '192.168.18.63',
  isConnected: false,
  pollIntervalId: null,
  pollFrequencyMs: 2500,
  isCameraStreaming: false,
  isCameraFrameInFlight: false,

  // Web Serial API (Kabel USB)
  port: null,
  reader: null,

  // Nilai sensor real-time (Awalnya kosong, menunggu pembacaan riil dari ESP32)
  currentData: {
    ph: null,
    humidity: null,
    temp: null,
    flow_rate: null
  },

  // Rekap & Riwayat data dari database MySQL
  recapData: [],
  rawHistory: [],
  period: 'realtime', // 'realtime', 'daily', 'weekly', 'monthly'
  viewMode: 'logs',

  // Filter Data Sensor
  filter: {
    search: '',
    status: 'all',
    dateFrom: '',
    dateTo: ''
  },

  // Ambang Batas Aman Sensor Hidroponik (pH, Kelembapan, dan Suhu)
  thresholds: JSON.parse(localStorage.getItem('pestguard_thresholds') || 'null') || {
    phMin: 5.5,
    phMax: 6.5,
    humMin: 55,
    humMax: 75,
    tempMin: 20.0,
    tempMax: 28.0,
    soundAlert: true,
    webAlert: true
  }
};

// ---------------------------------------------------------------------------
// 2. NAVIGASI SIDEBAR (ROUTING VIEW DASBOR / DATA SENSOR / FOTO / ALERTS / SETTINGS)
// ---------------------------------------------------------------------------
function initNavigation() {
  const navItems = [
    { id: 'navItemDashboard', viewId: 'viewDashboard', title: 'Dasbor', breadcrumb: 'Beranda / Dasbor' },
    { id: 'navItemSensorData', viewId: 'viewSensorData', title: 'Data Sensor', breadcrumb: 'Beranda / Data Sensor' },
    { id: 'navItemPhotos', viewId: 'viewPhotos', title: 'Galeri Foto Kamera', breadcrumb: 'Beranda / Galeri Foto' },
    { id: 'navItemAlerts', viewId: 'viewAlerts', title: 'Peringatan', breadcrumb: 'Beranda / Peringatan' },
    { id: 'navItemStepper', viewId: 'viewStepper', title: 'Kontrol Stepper', breadcrumb: 'Beranda / Kontrol Stepper' },
    { id: 'navItemSettings', viewId: 'viewSettings', title: 'Pengaturan Sistem', breadcrumb: 'Beranda / Pengaturan' }
  ];

  function switchTab(targetViewId) {
    navItems.forEach(item => {
      const elBtn = document.getElementById(item.id);
      const elView = document.getElementById(item.viewId);

      if (item.viewId === targetViewId) {
        if (elBtn) elBtn.classList.add('active');
        if (elView) elView.classList.remove('hidden');
        document.getElementById('topBarPageTitle').innerText = item.title;
        document.getElementById('topBarBreadcrumb').innerText = item.breadcrumb;
      } else {
        if (elBtn) elBtn.classList.remove('active');
        if (elView) elView.classList.add('hidden');
      }
    });

    // Sinkronisasi status aktif Mobile Bottom Nav Dock
    document.querySelectorAll('.mobile-nav-item').forEach(mBtn => {
      if (mBtn.getAttribute('data-view') === targetViewId) {
        mBtn.classList.add('active');
        mBtn.classList.remove('text-slate-500');
      } else {
        mBtn.classList.remove('active');
        mBtn.classList.add('text-slate-500');
      }
    });

    // Otomatis tutup sidebar di HP setelah menu diklik
    if (window.innerWidth < 768) {
      const sidebar = document.getElementById('mainSidebar');
      const backdrop = document.getElementById('sidebarBackdrop');
      if (sidebar) sidebar.classList.remove('mobile-open');
      if (backdrop) backdrop.classList.add('hidden');
    }

    if (window.lucide) {
      lucide.createIcons();
    }

    // Jika masuk ke Data Sensor, auto-refresh rekap
    if (targetViewId === 'viewSensorData') {
      loadSensorDataByPeriod();
    } else if (targetViewId === 'viewPhotos') {
      loadPhotosGallery();
    }
  }

  navItems.forEach(item => {
    const btn = document.getElementById(item.id);
    if (btn) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        let hash = 'dashboard';
        if (item.id === 'navItemSensorData') hash = 'sensordata';
        else if (item.id === 'navItemPhotos') hash = 'photos';
        else if (item.id === 'navItemAlerts') hash = 'alerts';
        else if (item.id === 'navItemStepper') hash = 'stepper';
        else if (item.id === 'navItemSettings') hash = 'settings';
        
        window.location.hash = hash;
        switchTab(item.viewId);
      });
    }
  });

  // Pasang event listener untuk Mobile Bottom Dock
  document.querySelectorAll('.mobile-nav-item').forEach(mBtn => {
    mBtn.addEventListener('click', (e) => {
      e.preventDefault();
      const targetView = mBtn.getAttribute('data-view');
      let hash = 'dashboard';
      if (targetView === 'viewSensorData') hash = 'sensordata';
      else if (targetView === 'viewPhotos') hash = 'photos';
      else if (targetView === 'viewAlerts') hash = 'alerts';
      else if (targetView === 'viewStepper') hash = 'stepper';
      else if (targetView === 'viewSettings') hash = 'settings';

      window.location.hash = hash;
      switchTab(targetView);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  // URL Hash routing fallback
  const handleHashRouting = () => {
    const hash = (window.location.hash || '').replace('#', '').toLowerCase();
    if (hash === 'sensordata' || hash === 'viewsensordata' || hash === 'sqldata' || hash === 'sql' || hash === 'database') switchTab('viewSensorData');
    else if (hash === 'photos' || hash === 'viewphotos' || hash === 'snapshots') switchTab('viewPhotos');
    else if (hash === 'alerts' || hash === 'viewalerts') switchTab('viewAlerts');
    else if (hash === 'stepper' || hash === 'viewstepper' || hash === 'motor') switchTab('viewStepper');
    else if (hash === 'settings' || hash === 'viewsettings') switchTab('viewSettings');
    else switchTab('viewDashboard');
  };

  window.addEventListener('hashchange', handleHashRouting);
  handleHashRouting();
}

// ---------------------------------------------------------------------------
// 2.1. TOGGLE & TUTUP SIDEBAR MENU (DESKTOP & MOBILE)
// ---------------------------------------------------------------------------
function initSidebarToggle() {
  const sidebar = document.getElementById('mainSidebar');
  const btnClose = document.getElementById('btnCloseSidebar');
  const btnToggle = document.getElementById('btnToggleSidebar');
  const backdrop = document.getElementById('sidebarBackdrop');

  if (!sidebar) return;

  const isMobile = () => window.innerWidth < 768;

  const closeSidebar = () => {
    if (isMobile()) {
      sidebar.classList.remove('mobile-open');
      if (backdrop) backdrop.classList.add('hidden');
    } else {
      sidebar.classList.add('collapsed');
      localStorage.setItem('pestguard_sidebar_collapsed', 'true');
    }
  };

  const openSidebar = () => {
    if (isMobile()) {
      sidebar.classList.add('mobile-open');
      if (backdrop) backdrop.classList.remove('hidden');
    } else {
      sidebar.classList.remove('collapsed');
      localStorage.setItem('pestguard_sidebar_collapsed', 'false');
    }
  };

  const toggleSidebar = () => {
    if (isMobile()) {
      if (sidebar.classList.contains('mobile-open')) {
        closeSidebar();
      } else {
        openSidebar();
      }
    } else {
      if (sidebar.classList.contains('collapsed')) {
        openSidebar();
      } else {
        closeSidebar();
      }
    }
  };

  if (btnClose) btnClose.addEventListener('click', closeSidebar);
  if (btnToggle) btnToggle.addEventListener('click', toggleSidebar);
  if (backdrop) backdrop.addEventListener('click', closeSidebar);

  // Restore saved desktop state (jika user sebelumnya menutup sidebar)
  if (!isMobile()) {
    const wasCollapsed = localStorage.getItem('pestguard_sidebar_collapsed') === 'true';
    if (wasCollapsed) {
      sidebar.classList.add('collapsed');
    }
  }

  // Jika navigasi diklik di mobile, otomatis tutup sidebar
  const navLinks = sidebar.querySelectorAll('.sidebar-link');
  navLinks.forEach(link => {
    link.addEventListener('click', () => {
      if (isMobile()) closeSidebar();
    });
  });
}

// ---------------------------------------------------------------------------
// 2.5. GALERI FOTO MONITORING KAMERA (SEMUA, HARIAN, BULANAN, TAHUNAN)
// ---------------------------------------------------------------------------
const PHOTO_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
const PHOTO_MONTHS_LONG = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember'];

function parsePhotoMetadata(photo) {
  let y = '', m = '', d = '', timeStr = '';

  if (photo.tanggal && /^\d{4}-\d{2}-\d{2}$/.test(photo.tanggal)) {
    const parts = photo.tanggal.split('-');
    y = parts[0];
    m = parts[1];
    d = parts[2];
    timeStr = `${parseInt(d, 10)} ${PHOTO_MONTHS_SHORT[parseInt(m, 10) - 1] || ''} ${y}, ${photo.jam || ''}`;
  } else {
    const match = (photo.filename || '').match(/snap_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/);
    if (match) {
      y = match[1];
      m = match[2];
      d = match[3];
      timeStr = `${parseInt(d, 10)} ${PHOTO_MONTHS_SHORT[parseInt(m, 10) - 1] || ''} ${y}, ${match[4]}:${match[5]}:${match[6]}`;
    }
  }

  if (!y) {
    const now = new Date();
    y = String(now.getFullYear());
    m = String(now.getMonth() + 1).padStart(2, '0');
    d = String(now.getDate()).padStart(2, '0');
    timeStr = photo.time || photo.filename;
  }

  const mIdx = Math.max(0, parseInt(m, 10) - 1);
  const dayNum = parseInt(d, 10);
  const dateObj = new Date(parseInt(y, 10), mIdx, dayNum);

  // Perhitungan Mingguan (Senin s/d Minggu)
  const dayOfWeek = dateObj.getDay();
  const diffToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  const monday = new Date(dateObj);
  monday.setDate(dateObj.getDate() + diffToMonday);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);

  // ISO Week number
  const dUTC = new Date(Date.UTC(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate()));
  dUTC.setUTCDate(dUTC.getUTCDate() + 4 - (dUTC.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(dUTC.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((dUTC - yearStart) / 86400000) + 1) / 7);
  const weekKey = `${dUTC.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  const mondayMonthName = PHOTO_MONTHS_SHORT[monday.getMonth()] || '';
  const sundayMonthName = PHOTO_MONTHS_SHORT[sunday.getMonth()] || '';
  const weekDisplay = monday.getMonth() === sunday.getMonth()
    ? `Minggu ${monday.getDate()} - ${sunday.getDate()} ${sundayMonthName} ${sunday.getFullYear()}`
    : `Minggu ${monday.getDate()} ${mondayMonthName} - ${sunday.getDate()} ${sundayMonthName} ${sunday.getFullYear()}`;

  return {
    year: y,
    yearDisplay: `Tahun ${y}`,
    month: `${y}-${m}`,
    monthDisplay: `${PHOTO_MONTHS_LONG[mIdx] || ''} ${y}`,
    week: weekKey,
    weekDisplay: weekDisplay,
    date: `${y}-${m}-${d}`,
    dateDisplay: `${dayNum} ${PHOTO_MONTHS_LONG[mIdx] || ''} ${y}`,
    timeFormatted: photo.time || timeStr,
    url: photo.url,
    filename: photo.filename
  };
}

let loadedPhotosData = [];
appState.photoPeriod = 'daily'; // Default: 'daily' (Harian)
appState.photoSpecificFilter = '';

async function loadPhotosGallery() {
  const countBadge = document.getElementById('galleryPhotoTotalBadge');
  const navBadge = document.getElementById('badgePhotoCount');
  const mobileNavBadge = document.getElementById('badgeMobilePhotoCount');

  try {
    const res = await fetch('/api/snapshots');
    const photos = await res.json();
    loadedPhotosData = Array.isArray(photos) ? photos : [];

    if (countBadge) countBadge.innerText = `${loadedPhotosData.length} Foto`;
    if (navBadge) navBadge.innerText = loadedPhotosData.length;
    if (mobileNavBadge) {
      mobileNavBadge.innerText = loadedPhotosData.length;
      if (loadedPhotosData.length > 0) mobileNavBadge.classList.remove('hidden');
      else mobileNavBadge.classList.add('hidden');
    }

    renderPhotosGalleryView();
  } catch (err) {
    console.warn('Gagal memuat daftar foto snapshot:', err);
  }
}

function renderPhotosGalleryView() {
  const container = document.getElementById('photosGridContainer');
  const emptyState = document.getElementById('photosEmptyState');
  if (!container) return;

  container.innerHTML = '';

  if (!loadedPhotosData || loadedPhotosData.length === 0) {
    if (emptyState) emptyState.classList.remove('hidden');
    return;
  }

  const period = appState.photoPeriod || 'daily';
  const filterVal = (appState.photoSpecificFilter || '').trim();

  // Parse all photo metadata
  let list = loadedPhotosData.map(p => parsePhotoMetadata(p));

  // Apply specific filter if any
  if (filterVal) {
    if (period === 'daily') {
      list = list.filter(item => item.date === filterVal);
    } else if (period === 'weekly') {
      const p = parsePhotoMetadata({ tanggal: filterVal });
      list = list.filter(item => item.week === p.week);
    } else if (period === 'monthly') {
      list = list.filter(item => item.month === filterVal);
    }
  }

  if (list.length === 0) {
    container.innerHTML = `
      <div class="col-span-full p-8 bg-white border border-slate-200 rounded-2xl text-center space-y-2">
        <i data-lucide="image-off" class="w-8 h-8 text-slate-300 mx-auto"></i>
        <p class="text-xs font-semibold text-slate-600">Tidak ada foto pada periode filter ini (${filterVal}).</p>
        <button onclick="resetPhotoPeriodFilter()" class="px-3 py-1 bg-emerald-50 text-emerald-700 text-xs rounded-lg hover:bg-emerald-100 font-semibold cursor-pointer">Tampilkan Semua Foto Harian</button>
      </div>
    `;
    if (emptyState) emptyState.classList.add('hidden');
    if (window.lucide) lucide.createIcons();
    return;
  }

  if (emptyState) emptyState.classList.add('hidden');

  // Mode Dikelompokkan (Harian / Mingguan / Bulanan)
  const groups = {};
  list.forEach(item => {
    let key = '';
    let title = '';
    if (period === 'daily') {
      key = item.date;
      title = `📅 ${item.dateDisplay}`;
    } else if (period === 'weekly') {
      key = item.week;
      title = `🗓️ ${item.weekDisplay}`;
    } else if (period === 'monthly') {
      key = item.month;
      title = `🗓️ ${item.monthDisplay}`;
    }
    if (!groups[key]) groups[key] = { title, items: [] };
    groups[key].items.push(item);
  });

  Object.keys(groups).forEach(key => {
    const g = groups[key];
    const headerDiv = document.createElement('div');
    headerDiv.className = 'col-span-full mt-4 first:mt-0 flex items-center justify-between pb-2 border-b border-slate-200 bg-slate-50/90 px-3.5 py-2 rounded-xl shadow-2xs';
    headerDiv.innerHTML = `
      <div class="flex items-center gap-2">
        <span class="w-2.5 h-2.5 rounded-full bg-emerald-500"></span>
        <h4 class="font-bold text-xs sm:text-sm text-slate-800">${g.title}</h4>
      </div>
      <span class="text-[11px] px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-semibold font-mono">${g.items.length} Foto</span>
    `;
    container.appendChild(headerDiv);

    g.items.forEach(photo => {
      container.appendChild(createPhotoCardElement(photo));
    });
  });

  // Pasang event listener Lightbox
  container.querySelectorAll('.photo-thumbnail').forEach(el => {
    el.addEventListener('click', () => {
      openPhotoLightbox(el.dataset.url, el.dataset.time, el.dataset.filename);
    });
  });

  if (window.lucide) lucide.createIcons();

  // OTOMATIS SCAN SEMUA FOTO YANG DITAMPILKAN DI GALERI (TANPA PERLU KLIK MANUAL)
  triggerAutoScanForVisiblePhotos(list);
}

function createPhotoCardElement(photo) {
  const safeId = (photo.filename || 'snap').replace(/[^a-zA-Z0-9_-]/g, '_');
  const card = document.createElement('div');
  card.id = `photoCard_${safeId}`;
  
  // Periksa apakah foto ini sudah memiliki riwayat inspeksi AI
  const cachedAi = appState.roboflowHistory && appState.roboflowHistory[photo.filename];
  
  // BORDER WARNA DINAMIS: HIJAU jika sehat, MERAH jika terdeteksi anomali/hama!
  let borderClass = 'border border-slate-200';
  if (cachedAi) {
    borderClass = cachedAi.has_detections 
      ? 'border-2 border-rose-500 shadow-md shadow-rose-500/20 ring-1 ring-rose-400/50' 
      : 'border-2 border-emerald-500 shadow-md shadow-emerald-500/20 ring-1 ring-emerald-400/50';
  }

  card.className = `sipetik-card bg-white ${borderClass} rounded-2xl overflow-hidden shadow-xs hover:shadow-lg transition-all duration-300 flex flex-col group relative`;
  
  // Mini buletin target pada thumbnail jika ada deteksi (ukuran ringkas & rapi)
  let miniCircles = '';
  if (cachedAi && cachedAi.has_detections && cachedAi.predictions && cachedAi.predictions.length > 0) {
    const w = cachedAi.image_dimensions?.width || 640;
    const h = cachedAi.image_dimensions?.height || 480;
    cachedAi.predictions.forEach(p => {
      // Ukuran buletan proporsional & kecil (18px - 34px) agar tidak menutupi daun
      const rawDim = Math.max(p.width || 12, p.height || 12);
      let sizePx = 18; // default spot kecil (karat putih / hama)
      if (rawDim > 50) {
        sizePx = 34; // daun layu / area luas
      } else if (rawDim > 20) {
        sizePx = 24; // bercak sedang
      }
      const leftPct = Math.max(4, Math.min(96, (p.x / w) * 100));
      const topPct = Math.max(4, Math.min(96, (p.y / h) * 100));
      miniCircles += `
        <div class="mini-ai-circle absolute rounded-full border border-rose-500 bg-rose-500/25 shadow-[0_0_8px_rgba(244,63,94,0.7)] pointer-events-none flex items-center justify-center -translate-x-1/2 -translate-y-1/2" style="left:${leftPct}%; top:${topPct}%; width:${sizePx}px; height:${sizePx}px;">
          <span class="w-1.5 h-1.5 rounded-full bg-white shadow-xs"></span>
          <span class="absolute inset-0 rounded-full border border-rose-400 animate-ping opacity-75"></span>
        </div>
      `;
    });
  }

  const aiTopBadge = cachedAi ? `
    <span id="photoTopBadge_${safeId}" class="absolute top-2 right-2 ${cachedAi.has_detections ? 'bg-rose-600' : 'bg-emerald-600'} text-white text-[9px] font-bold px-2.5 py-0.5 rounded-full shadow-md flex items-center gap-1 backdrop-blur-xs">
      <i data-lucide="${cachedAi.has_detections ? 'alert-circle' : 'check'}" class="w-2.5 h-2.5"></i>
      ${cachedAi.has_detections ? `${cachedAi.total_detections} Anomali` : 'Sehat'}
    </span>
  ` : `
    <span id="photoTopBadge_${safeId}" class="absolute top-2 right-2 bg-slate-900/70 text-slate-200 text-[9px] font-medium px-2 py-0.5 rounded-full shadow-xs flex items-center gap-1 backdrop-blur-xs">
      <i data-lucide="sparkles" class="w-2.5 h-2.5 text-amber-400 animate-pulse"></i> Auto-Scan
    </span>
  `;

  const photoLoc = appState.photoLocations && appState.photoLocations[photo.filename];
  const locBadge = photoLoc ? `
    <span class="absolute bottom-2 left-2 bg-indigo-950/85 backdrop-blur-xs text-indigo-100 text-[10px] font-bold px-2 py-0.5 rounded-md flex items-center gap-1 shadow-xs border border-indigo-400/30 max-w-[90%] truncate">
      <i data-lucide="map-pin" class="w-2.5 h-2.5 text-amber-400 shrink-0"></i> #${photoLoc.order} · ${photoLoc.name} (${photoLoc.x},${photoLoc.y})
    </span>
  ` : '';

  card.innerHTML = `
    <div id="photoThumbnail_${safeId}" class="relative overflow-hidden bg-slate-900 aspect-video cursor-pointer photo-thumbnail" data-url="${photo.url}" data-time="${photo.timeFormatted}" data-filename="${photo.filename}">
      <img src="${photo.url}" alt="${photo.filename}" class="w-full h-full object-cover group-hover:scale-105 transition duration-300" loading="lazy">
      ${miniCircles}
      <div class="absolute inset-0 bg-slate-900/30 opacity-0 group-hover:opacity-100 transition flex items-center justify-center">
        <span class="bg-white/95 text-slate-800 text-xs font-bold px-3 py-1.5 rounded-full shadow-md flex items-center gap-1.5 backdrop-blur-xs">
          <i data-lucide="zoom-in" class="w-3.5 h-3.5 text-emerald-600"></i> Perbesar Foto
        </span>
      </div>
      <span class="absolute top-2 left-2 bg-slate-900/80 backdrop-blur-xs text-white text-[10px] font-mono px-2 py-0.5 rounded-md flex items-center gap-1 shadow-xs">
        <i data-lucide="clock" class="w-2.5 h-2.5 text-emerald-400"></i> ${photo.timeFormatted}
      </span>
      ${aiTopBadge}
      ${locBadge}
    </div>

    <!-- Status Hasil AI Langsung di Bawah Foto -->
    <div class="px-3 py-2 bg-slate-50 border-t border-slate-100 flex items-center justify-between text-xs">
      <div id="photoStatusBanner_${safeId}" class="flex items-center gap-1.5 truncate">
        ${cachedAi ? (cachedAi.has_detections 
          ? `<span class="text-rose-600 font-bold flex items-center gap-1 text-[11px]"><span class="w-2 h-2 rounded-full bg-rose-600 animate-pulse"></span> Terdeteksi: ${cachedAi.predictions[0]?.class || 'Hama'} (${cachedAi.total_detections})</span>`
          : `<span class="text-emerald-700 font-bold flex items-center gap-1 text-[11px]"><span class="w-2 h-2 rounded-full bg-emerald-500"></span> Daun Sehat &amp; Normal</span>`)
          : `<span class="text-amber-600 font-medium text-[11px] flex items-center gap-1 animate-pulse"><i data-lucide="loader-2" class="w-3 h-3 animate-spin text-amber-500"></i> Memindai AI...</span>`
        }
      </div>
      <button onclick="inspectPhotoFromCard(event, '${photo.filename}', '${photo.url}', '${photo.timeFormatted}')" class="px-2 py-0.5 rounded bg-emerald-50 hover:bg-emerald-600 text-emerald-700 hover:text-white border border-emerald-200 text-[11px] font-bold transition flex items-center gap-1 cursor-pointer shrink-0">
        <i data-lucide="sparkles" class="w-2.5 h-2.5 text-amber-500"></i> Detail
      </button>
    </div>

    <div class="px-3.5 py-2.5 flex items-center justify-between text-xs mt-auto bg-white border-t border-slate-100 gap-1.5">
      <span class="font-mono text-[10px] text-slate-400 truncate max-w-[120px]" title="${photo.filename}">${photo.filename}</span>
      <div class="flex items-center gap-1 shrink-0">
        <a href="${photo.url}" download="${photo.filename}" class="p-1 text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded-lg transition" title="Unduh Foto">
          <i data-lucide="download" class="w-3.5 h-3.5"></i>
        </a>
        <button onclick="deleteSingleSnapshot('${photo.filename}')" class="p-1 text-rose-500 hover:text-rose-700 hover:bg-rose-50 rounded-lg transition cursor-pointer" title="Hapus Foto">
          <i data-lucide="trash-2" class="w-3.5 h-3.5"></i>
        </button>
      </div>
    </div>
  `;
  return card;
}

function setPhotoPeriod(period) {
  appState.photoPeriod = period;
  appState.photoSpecificFilter = '';

  const buttons = [
    { id: 'btnPhotoPeriodDaily', period: 'daily' },
    { id: 'btnPhotoPeriodWeekly', period: 'weekly' },
    { id: 'btnPhotoPeriodMonthly', period: 'monthly' }
  ];

  buttons.forEach(b => {
    const el = document.getElementById(b.id);
    if (!el) return;
    if (b.period === period) {
      el.className = 'photo-period-btn px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 text-white shadow-xs transition cursor-pointer flex items-center justify-center gap-1.5';
    } else {
      el.className = 'photo-period-btn px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900 hover:bg-white/70 transition cursor-pointer flex items-center justify-center gap-1.5';
    }
  });

  const dateContainer = document.getElementById('photoSpecificDateContainer');
  const dateInput = document.getElementById('photoSpecificDateInput');
  const dateLabel = document.getElementById('photoSpecificDateLabel');

  if (dateInput) dateInput.value = '';

  if (dateContainer) dateContainer.classList.remove('hidden');
  if (dateInput && dateLabel) {
    if (period === 'daily') {
      dateInput.type = 'date';
      dateLabel.innerText = 'Pilih Hari:';
    } else if (period === 'weekly') {
      dateInput.type = 'date';
      dateLabel.innerText = 'Pilih Hari:';
    } else if (period === 'monthly') {
      dateInput.type = 'month';
      dateLabel.innerText = 'Pilih Bulan:';
    }
  }

  if (window.lucide) lucide.createIcons();
  renderPhotosGalleryView();
}

function applyPhotoSpecificDate(val) {
  appState.photoSpecificFilter = val;
  renderPhotosGalleryView();
}

function resetPhotoPeriodFilter() {
  const dateInput = document.getElementById('photoSpecificDateInput');
  if (dateInput) dateInput.value = '';
  appState.photoSpecificFilter = '';
  setPhotoPeriod('daily');
}

window.setPhotoPeriod = setPhotoPeriod;
window.applyPhotoSpecificDate = applyPhotoSpecificDate;
window.resetPhotoPeriodFilter = resetPhotoPeriodFilter;

// Inisialisasi Cache Hasil Roboflow dari LocalStorage
if (!appState.roboflowHistory) {
  try {
    appState.roboflowHistory = JSON.parse(localStorage.getItem('pestguard_roboflow_results_v7') || '{}');
  } catch (e) {
    appState.roboflowHistory = {};
  }
}

function openPhotoLightbox(url, time, filename) {
  const modal = document.getElementById('photoLightboxModal');
  const img = document.getElementById('lightboxImage');
  const title = document.getElementById('lightboxPhotoTitle');
  const timeEl = document.getElementById('lightboxTimestamp');
  const dlBtn = document.getElementById('lightboxDownloadBtn');
  const openNewTab = document.getElementById('lightboxOpenNewTabBtn');
  const boxes = document.getElementById('lightboxAiBoxesContainer');
  const resBox = document.getElementById('lightboxAiResultBox');
  const btnInspectText = document.getElementById('btnLightboxInspectAiText');

  if (!modal || !img) return;

  // Simpan data foto aktif ke state
  const actualFilename = filename || (url ? url.split('/').pop() : 'snapshot.jpg');
  appState.activeLightboxPhoto = { url, time, filename: actualFilename };

  img.src = url;
  const loc = appState.photoLocations && appState.photoLocations[actualFilename];
  const locText = loc ? ` | 📍 Urutan #${loc.order} · ${loc.name} (X:${loc.x}, Y:${loc.y})` : '';
  if (title) title.innerText = `Snapshot Foto: ${time || actualFilename}`;
  if (timeEl) timeEl.innerText = `Waktu Pengambilan: ${time || '-'}${locText}`;
  if (dlBtn) dlBtn.href = url;
  if (openNewTab) openNewTab.href = url;
  if (btnInspectText) btnInspectText.innerText = 'Inspeksi AI Roboflow';

  // Bersihkan buletin deteksi lama
  if (boxes) boxes.innerHTML = '';

  // Reset border lightbox viewfinder sebelum scan selesai
  const imgWrapper = document.getElementById('lightboxImageWrapper');
  if (imgWrapper) {
    imgWrapper.className = 'relative inline-flex items-center justify-center max-h-full max-w-full rounded-2xl border-2 border-slate-700/50 p-1 transition-all duration-300';
  }

  modal.classList.remove('hidden');

  // HASIL LANGSUNG DITUNJUKKAN:
  // Jika sudah ada riwayat di cache, langsung tampilkan buletin & hasil.
  // Jika belum, langsung OTOMATIS jalankan inspeksi AI seketika!
  const cached = appState.roboflowHistory[actualFilename];
  if (cached) {
    displayRoboflowResultInLightbox(cached);
  } else {
    runAiInspectionOnCurrentPhoto();
  }
}

function inspectPhotoFromCard(event, filename, url, time) {
  if (event) event.stopPropagation();
  openPhotoLightbox(url, time, filename);
}

async function runAiInspectionOnCurrentPhoto() {
  const active = appState.activeLightboxPhoto;
  if (!active || !active.filename) return;

  const btn = document.getElementById('btnLightboxInspectAi');
  const btnText = document.getElementById('btnLightboxInspectAiText');
  const resBox = document.getElementById('lightboxAiResultBox');
  const statusText = document.getElementById('lightboxAiStatusText');
  const statusBadge = document.getElementById('lightboxAiStatusBadge');
  const statusDot = document.getElementById('lightboxAiStatusDot');
  const summaryText = document.getElementById('lightboxAiSummaryText');
  const boxes = document.getElementById('lightboxAiBoxesContainer');

  if (btn) btn.disabled = true;
  if (btnText) btnText.innerHTML = '<span class="inline-flex items-center gap-1.5"><i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i> Memeriksa Roboflow...</span>';
  if (window.lucide) lucide.createIcons();

  if (resBox) resBox.classList.remove('hidden');
  if (statusText) statusText.innerText = 'Model AI sedang menganalisis daun...';
  if (statusBadge) statusBadge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30 flex items-center gap-1.5';
  if (statusDot) statusDot.className = 'w-2 h-2 rounded-full bg-amber-400 animate-ping';
  if (summaryText) summaryText.innerText = 'Mengirim citra foto ke endpoint model AI Roboflow (marvin-warrentan/inspeksi-daun-hidroponik)...';
  if (boxes) boxes.innerHTML = '';

  try {
    const res = await fetch('/api/roboflow/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: active.filename })
    });

    const data = await res.json();
    if (!data.success) {
      throw new Error(data.error || 'Gagal memproses inspeksi AI');
    }

    // Simpan ke riwayat lokal
    appState.roboflowHistory[active.filename] = data;
    try {
      localStorage.setItem('pestguard_roboflow_results_v7', JSON.stringify(appState.roboflowHistory));
    } catch (e) {}

    // Tampilkan hasil di modal (lingkaran & diagnosis)
    displayRoboflowResultInLightbox(data);

    // Refresh galeri untuk memunculkan badge status & buletin mini di card
    renderPhotosGalleryView();

  } catch (err) {
    console.error('Error saat inspeksi Roboflow:', err);
    if (statusText) statusText.innerText = 'Gagal Inspeksi AI';
    if (statusBadge) statusBadge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/30 flex items-center gap-1.5';
    if (summaryText) summaryText.innerText = `Terjadi kendala: ${err.message}. Pastikan koneksi internet laptop aktif untuk menghubungi serverless Roboflow.`;
  } finally {
    if (btn) btn.disabled = false;
    if (btnText) btnText.innerText = 'Inspeksi Ulang AI';
    if (window.lucide) lucide.createIcons();
  }
}

function displayRoboflowResultInLightbox(data) {
  const resBox = document.getElementById('lightboxAiResultBox');
  const statusText = document.getElementById('lightboxAiStatusText');
  const statusBadge = document.getElementById('lightboxAiStatusBadge');
  const statusDot = document.getElementById('lightboxAiStatusDot');
  const summaryText = document.getElementById('lightboxAiSummaryText');
  const timeText = document.getElementById('lightboxAiTimeText');
  const listEl = document.getElementById('lightboxAiDetectionsList');

  if (!resBox) return;
  resBox.classList.remove('hidden');

  if (timeText) timeText.innerText = `Diperiksa: ${data.inspected_at || 'Baru Saja'}`;
  if (summaryText) summaryText.innerText = data.summary || data.status;

  if (data.has_detections) {
    if (statusText) statusText.innerText = data.status || `Terdeteksi ${data.total_detections} Objek`;
    if (statusBadge) statusBadge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/40 flex items-center gap-1.5';
    if (statusDot) statusDot.className = 'w-2 h-2 rounded-full bg-rose-400';
  } else {
    if (statusText) statusText.innerText = 'Daun Sehat / Bebas Hama';
    if (statusBadge) statusBadge.className = 'px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 flex items-center gap-1.5';
    if (statusDot) statusDot.className = 'w-2 h-2 rounded-full bg-emerald-400';
  }

  // Render chip label deteksi
  if (listEl) {
    listEl.innerHTML = '';
    if (data.predictions && data.predictions.length > 0) {
      data.predictions.forEach(p => {
        const chip = document.createElement('span');
        chip.className = 'px-2.5 py-1 rounded-lg bg-rose-500/20 border border-rose-500/40 text-rose-200 text-xs font-mono flex items-center gap-1.5 shadow-2xs';
        chip.innerHTML = `<i data-lucide="crosshair" class="w-3.5 h-3.5 text-rose-400"></i> <strong class="text-white">${p.class}</strong> (${p.confidence}%)${p.color_verified ? ' <span class="text-[10px] bg-emerald-950/80 text-emerald-300 px-1 py-0.2 rounded border border-emerald-500/30 font-sans">Warna Valid</span>' : ''}`;
        listEl.appendChild(chip);
      });
    } else {
      const chip = document.createElement('span');
      chip.className = 'px-2.5 py-1 rounded-lg bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-xs flex items-center gap-1.5 font-medium';
      chip.innerHTML = '<i data-lucide="check-circle-2" class="w-3.5 h-3.5 text-emerald-400"></i> 100% Kondisi Fisik Daun Prima &amp; Bersih (Spektrum Hijau Normal)';
      listEl.appendChild(chip);
    }
  }

  if (summaryText && data.color_verification && data.color_verification.status) {
    summaryText.innerHTML = `${data.summary || data.status} <div class="mt-1.5 text-[11px] text-teal-300/90 flex items-center gap-1.5"><i data-lucide="eye" class="w-3.5 h-3.5 text-teal-400"></i> ${data.color_verification.status}</div>`;
  }

  // Update border wrapper foto Lightbox: HIJAU jika sehat, MERAH jika anomali!
  const imgWrapper = document.getElementById('lightboxImageWrapper');
  if (imgWrapper) {
    if (data.has_detections) {
      imgWrapper.className = 'relative inline-flex items-center justify-center max-h-full max-w-full rounded-2xl border-4 border-rose-500 shadow-[0_0_35px_rgba(244,63,94,0.45)] p-1 transition-all duration-300 ring-2 ring-rose-400/60';
    } else {
      imgWrapper.className = 'relative inline-flex items-center justify-center max-h-full max-w-full rounded-2xl border-4 border-emerald-500 shadow-[0_0_35px_rgba(16,185,129,0.45)] p-1 transition-all duration-300 ring-2 ring-emerald-400/60';
    }
  }

  // Gambar Buletin Lingkaran Target di atas foto
  drawRoboflowBoxes(data.predictions, data.image_dimensions?.width, data.image_dimensions?.height);

  if (window.lucide) lucide.createIcons();
}

function drawRoboflowBoxes(predictions, imgWidth, imgHeight) {
  const container = document.getElementById('lightboxAiBoxesContainer');
  const imgEl = document.getElementById('lightboxImage');
  if (!container || !imgEl) return;
  container.innerHTML = '';

  const w = imgWidth || imgEl.naturalWidth || 640;
  const h = imgHeight || imgEl.naturalHeight || 480;

  // JIKA TIDAK ADA DETEKSI ANOMALI (100% DAUN SEHAT): TAMPILKAN BULETAN HIJAU
  if (!predictions || predictions.length === 0) {
    const healthyBadge = document.createElement('div');
    healthyBadge.className = 'absolute inset-0 flex items-center justify-center pointer-events-none animate-in zoom-in duration-300';
    healthyBadge.innerHTML = `
      <div class="rounded-full bg-emerald-700/90 text-white px-5 py-2.5 flex items-center gap-3 shadow-2xl backdrop-blur-md border border-emerald-400/50">
        <div class="w-7 h-7 rounded-full bg-white text-emerald-700 flex items-center justify-center font-black text-sm shadow">✓</div>
        <div class="text-left">
          <div class="text-xs font-extrabold leading-tight">100% Daun Sehat &amp; Prima</div>
          <div class="text-[10px] text-emerald-100 font-medium">Bebas hama / penyakit hidroponik</div>
        </div>
      </div>
    `;
    container.appendChild(healthyBadge);
    setTimeout(() => {
      healthyBadge.classList.add('transition-opacity', 'duration-700', 'opacity-0');
      setTimeout(() => healthyBadge.remove(), 700);
    }, 2800);
    return;
  }

  // BULETIN LINGKARAN TARGET DI SETIAP DETEKSI OBJEK (UKURAN KOMPAK & RAPI)
  predictions.forEach((p, idx) => {
    // Gunakan diameter lingkaran yang ringkas & proporsional
    const rawDim = Math.max(p.width || 16, p.height || 16);
    let diameter = Math.max(28, Math.min(rawDim * 0.55, 60));
    if (rawDim <= 25) diameter = 28; // spot kecil (karat putih / hama)

    const leftPct = Math.max(2, Math.min(98, (p.x / w) * 100));
    const topPct = Math.max(2, Math.min(98, (p.y / h) * 100));

    const circle = document.createElement('div');
    circle.className = 'absolute rounded-full border-2 border-rose-500 bg-rose-500/20 shadow-[0_0_16px_rgba(244,63,94,0.7)] flex items-center justify-center animate-pulse pointer-events-auto cursor-pointer group transition-transform hover:scale-115 -translate-x-1/2 -translate-y-1/2';
    circle.style.left = `${leftPct}%`;
    circle.style.top = `${topPct}%`;
    circle.style.width = `${diameter}px`;
    circle.style.height = `${diameter}px`;

    // Garis luar animasi ping berdenyut
    const pingRing = document.createElement('div');
    pingRing.className = 'absolute inset-0 rounded-full border-2 border-rose-400 animate-ping opacity-60 pointer-events-none';

    // Garis bidik silang halus (crosshairs)
    const crossH = document.createElement('div');
    crossH.className = 'absolute w-full h-[1px] bg-rose-300/40 pointer-events-none';
    const crossV = document.createElement('div');
    crossV.className = 'absolute h-full w-[1px] bg-rose-300/40 pointer-events-none';

    // Titik fokus bidik tengah
    const centerDot = document.createElement('div');
    centerDot.className = 'w-2 h-2 rounded-full bg-white shadow ring-2 ring-rose-600 z-10';

    // Label Kapsul Melayang di Atas Lingkaran
    const label = document.createElement('div');
    label.className = 'absolute -top-7 bg-rose-600 text-white font-bold text-[10px] sm:text-[11px] px-2.5 py-0.5 rounded-full shadow-xl whitespace-nowrap flex items-center gap-1.5 border border-white/20 transform -translate-y-1 z-20';
    label.innerHTML = `
      <span class="w-1.5 h-1.5 rounded-full bg-white animate-pulse"></span>
      <span class="uppercase tracking-wide">${p.class}</span>
      <span class="bg-rose-950/80 px-1.5 py-0.2 rounded-full font-mono text-[9px] text-rose-200">${(p.confidence).toFixed(0)}%</span>
    `;

    circle.appendChild(pingRing);
    circle.appendChild(crossH);
    circle.appendChild(crossV);
    circle.appendChild(centerDot);
    circle.appendChild(label);
    container.appendChild(circle);
  });
}

// BATCH INSPEKSI SEMUA FOTO SECARA OTOMATIS
async function runBatchAiInspection() {
  const photos = appState.allPhotosList || [];
  if (photos.length === 0) {
    alert('Belum ada foto yang tersedia untuk diinspeksi.');
    return;
  }

  const btn = document.getElementById('btnBatchAiInspect');
  const btnText = document.getElementById('btnBatchAiInspectText');
  if (btn) btn.disabled = true;

  let scannedCount = 0;
  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    if (btnText) btnText.innerText = `Memeriksa (${i + 1}/${photos.length})...`;
    
    // Periksa jika belum ada di cache
    if (!appState.roboflowHistory[p.filename]) {
      try {
        const res = await fetch('/api/roboflow/inspect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: p.filename })
        });
        const data = await res.json();
        if (data.success) {
          appState.roboflowHistory[p.filename] = data;
          scannedCount++;
        }
      } catch (e) {
        console.error('Batch inspect error on', p.filename, e);
      }
    }
  }

  try {
    localStorage.setItem('pestguard_roboflow_results_v7', JSON.stringify(appState.roboflowHistory));
  } catch (e) {}

  if (btn) btn.disabled = false;
  if (btnText) btnText.innerText = 'Inspeksi AI Semua Foto';
  renderPhotosGalleryView();
  showToast(`Selesai! Seluruh foto telah diperiksa dengan model Roboflow AI.`, 'success');
}

// =========================================================================
// SISTEM AUTO-SCAN AI ROBOFLOW (OTOMATIS BERJALAN SAAT BERADA DI GALERI)
// =========================================================================
let autoScanQueue = [];
let isAutoScanning = false;
const activeScanningSet = new Set();

function updatePhotoCardWithAiResult(filename, data) {
  const safeId = (filename || 'snap').replace(/[^a-zA-Z0-9_-]/g, '_');
  const card = document.getElementById(`photoCard_${safeId}`);
  if (!card) return;

  // BORDER WARNA DINAMIS: HIJAU jika sehat, MERAH jika terdeteksi anomali/hama!
  if (data.has_detections) {
    card.className = 'sipetik-card bg-white border-2 border-rose-500 rounded-2xl overflow-hidden shadow-md shadow-rose-500/20 transition-all duration-300 flex flex-col group relative ring-1 ring-rose-400/50';
  } else {
    card.className = 'sipetik-card bg-white border-2 border-emerald-500 rounded-2xl overflow-hidden shadow-md shadow-emerald-500/20 transition-all duration-300 flex flex-col group relative ring-1 ring-emerald-400/50';
  }

  const topBadge = document.getElementById(`photoTopBadge_${safeId}`);
  const statusBanner = document.getElementById(`photoStatusBanner_${safeId}`);
  const thumb = document.getElementById(`photoThumbnail_${safeId}`);

  if (topBadge) {
    topBadge.className = `absolute top-2 right-2 ${data.has_detections ? 'bg-rose-600' : 'bg-emerald-600'} text-white text-[9px] font-bold px-2 py-0.5 rounded-full shadow-xs flex items-center gap-1 backdrop-blur-xs`;
    topBadge.innerHTML = `<i data-lucide="${data.has_detections ? 'alert-circle' : 'check'}" class="w-2.5 h-2.5"></i> ${data.has_detections ? `${data.total_detections} Anomali` : 'Sehat'}`;
  }

  if (statusBanner) {
    statusBanner.innerHTML = data.has_detections
      ? `<span class="text-rose-600 font-bold flex items-center gap-1 text-[11px]"><span class="w-2 h-2 rounded-full bg-rose-600 animate-pulse"></span> Terdeteksi: ${data.predictions[0]?.class || 'Hama'} (${data.total_detections})</span>`
      : `<span class="text-emerald-700 font-bold flex items-center gap-1 text-[11px]"><span class="w-2 h-2 rounded-full bg-emerald-500"></span> Daun Sehat &amp; Normal</span>`;
  }

  // Tambahkan buletin lingkaran target di thumbnail jika ada deteksi
  if (thumb && data.has_detections && data.predictions && data.predictions.length > 0) {
    const w = data.image_dimensions?.width || 640;
    const h = data.image_dimensions?.height || 480;
    
    // Bersihkan buletin lama
    thumb.querySelectorAll('.mini-ai-circle').forEach(el => el.remove());

    data.predictions.forEach(p => {
      const rawDim = Math.max(p.width || 12, p.height || 12);
      let sizePx = 18;
      if (rawDim > 50) {
        sizePx = 34;
      } else if (rawDim > 20) {
        sizePx = 24;
      }
      const leftPct = Math.max(4, Math.min(96, (p.x / w) * 100));
      const topPct = Math.max(4, Math.min(96, (p.y / h) * 100));

      const circle = document.createElement('div');
      circle.className = 'mini-ai-circle absolute rounded-full border border-rose-500 bg-rose-500/25 shadow-[0_0_8px_rgba(244,63,94,0.7)] pointer-events-none flex items-center justify-center -translate-x-1/2 -translate-y-1/2';
      circle.style.left = `${leftPct}%`;
      circle.style.top = `${topPct}%`;
      circle.style.width = `${sizePx}px`;
      circle.style.height = `${sizePx}px`;
      circle.innerHTML = `
        <span class="w-1.5 h-1.5 rounded-full bg-white shadow-xs"></span>
        <span class="absolute inset-0 rounded-full border border-rose-400 animate-ping opacity-75"></span>
      `;
      thumb.appendChild(circle);
    });
  }

  if (window.lucide) lucide.createIcons();
}

function triggerAutoScanForVisiblePhotos(photosList) {
  if (!photosList || photosList.length === 0) return;

  // Filter foto yang belum pernah di-scan dan belum sedang di-scan
  const pendingPhotos = photosList.filter(p => !appState.roboflowHistory[p.filename] && !activeScanningSet.has(p.filename));
  if (pendingPhotos.length === 0) return;

  pendingPhotos.forEach(p => {
    activeScanningSet.add(p.filename);
    autoScanQueue.push(p);
  });

  if (!isAutoScanning) {
    processAutoScanQueue();
  }
}

async function processAutoScanQueue() {
  if (autoScanQueue.length === 0) {
    isAutoScanning = false;
    return;
  }

  isAutoScanning = true;
  const photo = autoScanQueue.shift();

  try {
    const res = await fetch('/api/roboflow/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: photo.filename })
    });
    const data = await res.json();
    if (data.success) {
      appState.roboflowHistory[photo.filename] = data;
      try {
        localStorage.setItem('pestguard_roboflow_results_v7', JSON.stringify(appState.roboflowHistory));
      } catch (e) {}

      // Langsung perbarui kartu pada galeri seketika!
      updatePhotoCardWithAiResult(photo.filename, data);
    }
  } catch (err) {
    console.warn(`[Auto-Scan AI] Lewati ${photo.filename}:`, err.message);
  } finally {
    activeScanningSet.delete(photo.filename);
    // Beri jeda 350ms antar foto agar lancar
    setTimeout(processAutoScanQueue, 350);
  }
}

window.openPhotoLightbox = openPhotoLightbox;
window.inspectPhotoFromCard = inspectPhotoFromCard;
window.runAiInspectionOnCurrentPhoto = runAiInspectionOnCurrentPhoto;
window.runBatchAiInspection = runBatchAiInspection;

function initPhotoGalleryControls() {
  const btnRefresh = document.getElementById('btnRefreshPhotos');
  const btnCapture = document.getElementById('btnTriggerCaptureNow');
  const modal = document.getElementById('photoLightboxModal');
  const btnClose = document.getElementById('lightboxCloseBtn');

  if (btnRefresh) {
    btnRefresh.addEventListener('click', () => {
      loadPhotosGallery();
    });
  }

  if (btnCapture) {
    btnCapture.addEventListener('click', async () => {
      const originalText = btnCapture.innerHTML;
      btnCapture.disabled = true;
      btnCapture.innerHTML = '<i data-lucide="loader" class="w-3.5 h-3.5 animate-spin"></i> Mengambil...';
      if (window.lucide) lucide.createIcons();

      try {
        const targetIp = appState.espIp || '192.168.18.63';
        const res = await fetch('/api/capture-snapshot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ip: targetIp })
        });
        const data = await res.json();
        if (data.success) {
          alert('📸 Foto berhasil diambil langsung dari Sistem!');
          loadPhotosGallery();
        } else {
          alert('⚠️ Gagal mengambil foto: ' + (data.error || 'Pastikan perangkat sistem online'));
        }
      } catch (err) {
        alert('⚠️ Gagal menghubungi server dashboard.');
      } finally {
        btnCapture.disabled = false;
        btnCapture.innerHTML = originalText;
        if (window.lucide) lucide.createIcons();
      }
    });
  }

  if (btnClose && modal) {
    btnClose.addEventListener('click', () => modal.classList.add('hidden'));
    modal.addEventListener('click', (e) => {
      if (e.target === modal) modal.classList.add('hidden');
    });
  }

  // Muat status badge foto di awal
  loadPhotosGallery();
}

// ---------------------------------------------------------------------------
// 3. REKAPITULASI DATA SENSOR PER HARI (PERSIS SCREENSHOT 1)
// ---------------------------------------------------------------------------
async function loadSensorDataByPeriod() {
  const period = appState.period || 'realtime';
  const countInfo = document.getElementById('tableRecordCountInfo');

  if (period === 'realtime') {
    appState.viewMode = 'logs';
    await fetchRawHistoryData();
  } else {
    appState.viewMode = 'recap';
    const periodLabel = period === 'daily' ? 'Harian' : (period === 'weekly' ? 'Mingguan' : 'Bulanan');
    if (countInfo) countInfo.innerText = `Memuat Rekapitulasi ${periodLabel} MySQL...`;

    try {
      const res = await fetch(`/api/mysql-recap?period=${period}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const data = (json && json.data) ? json.data : [];
      appState.recapData = data;
      renderRecapKPIs(data, period);
      renderSensorTableRows(filterSensorData(data, false), false);
    } catch (err) {
      console.warn(`Gagal memuat rekap ${period}:`, err);
    }
  }
}

async function fetchRawHistoryData() {
  try {
    const res = await fetch('/api/mysql-logs?limit=200');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const data = (json && json.data) ? json.data : (Array.isArray(json) ? json : []);
    appState.rawHistory = data;
    renderMySqlKPIs(data);
    if (appState.period === 'realtime') {
      renderSensorTableRows(filterSensorData(data, true), true);
    }
  } catch (err) {
    console.warn('Gagal mengambil /api/mysql-logs:', err);
    try {
      const res2 = await fetch('/api/history');
      const data2 = await res2.json();
      const list2 = Array.isArray(data2) ? data2 : (data2.data || []);
      appState.rawHistory = list2;
      renderMySqlKPIs(list2);
      if (appState.period === 'realtime') {
        renderSensorTableRows(filterSensorData(list2, true), true);
      }
    } catch (e) {}
  }
}

function renderMySqlKPIs(items) {
  const elDays = document.getElementById('recapTotalDays');
  const elPh = document.getElementById('recapAvgPh');
  const elTemp = document.getElementById('recapAvgTemp');
  const elLabel = document.getElementById('recapTotalLabel');
  const elDesc = document.getElementById('recapPeriodDesc');

  if (elLabel) elLabel.innerText = 'TOTAL LOG REAL-TIME';
  if (elDesc) elDesc.innerText = 'MySQL: sensor_logs';

  if (!items || items.length === 0) {
    if (elDays) elDays.innerText = '0 Baris';
    if (elPh) elPh.innerText = '-';
    if (elTemp) elTemp.innerText = '-';
    return;
  }
  const count = items.length;
  const avgPh = (items.reduce((acc, cur) => acc + (parseFloat(cur.ph) || 0), 0) / count).toFixed(2);
  const avgTemp = (items.reduce((acc, cur) => acc + (parseFloat(cur.temperature !== undefined ? cur.temperature : (cur.temp || 0)) || 0), 0) / count).toFixed(1);

  if (elDays) elDays.innerText = `${count} Baris`;
  if (elPh) elPh.innerText = avgPh;
  if (elTemp) elTemp.innerText = `${avgTemp}°C`;
}

function renderRecapKPIs(items, period = 'daily') {
  const elDays = document.getElementById('recapTotalDays');
  const elPh = document.getElementById('recapAvgPh');
  const elTemp = document.getElementById('recapAvgTemp');
  const elLabel = document.getElementById('recapTotalLabel');
  const elDesc = document.getElementById('recapPeriodDesc');

  let unit = 'Hari';
  if (period === 'weekly') unit = 'Minggu';
  if (period === 'monthly') unit = 'Bulan';

  if (elLabel) elLabel.innerText = `TOTAL ${unit.toUpperCase()} TERREKAM`;
  if (elDesc) elDesc.innerText = `Rekapitulasi MySQL (${unit})`;

  if (!items || items.length === 0) {
    if (elDays) elDays.innerText = `0 ${unit}`;
    if (elPh) elPh.innerText = '-';
    if (elTemp) elTemp.innerText = '-';
    return;
  }
  const countDays = items.length;
  const avgPh = (items.reduce((acc, cur) => acc + (parseFloat(cur.avg_ph) || 0), 0) / countDays).toFixed(2);
  const avgTemp = (items.reduce((acc, cur) => acc + (parseFloat(cur.avg_temp) || 0), 0) / countDays).toFixed(1);

  if (elDays) elDays.innerText = `${countDays} ${unit}`;
  if (elPh) elPh.innerText = avgPh;
  if (elTemp) elTemp.innerText = `${avgTemp}°C`;
}

function filterSensorData(list, isRawLogs = false) {
  const q = appState.filter.search.toLowerCase().trim();
  const st = appState.filter.status;
  const from = appState.filter.dateFrom;
  const to = appState.filter.dateTo;

  return list.filter(item => {
    // Filter status
    if (st !== 'all') {
      const itemStatus = (item.status || '').toLowerCase();
      if (itemStatus !== st.toLowerCase()) return false;
    }

    // Filter tanggal
    const dateStr = item.date || (item.created_at ? item.created_at.split('T')[0] : (item.timestamp ? item.timestamp.split('T')[0] : ''));
    if (from && dateStr && dateStr < from) return false;
    if (to && dateStr && dateStr > to) return false;

    // Filter pencarian
    if (q) {
      const hay = `${item.date || ''} ${item.display_date || ''} ${item.status || ''} ${item.notes || ''} ${item.created_at || ''} ${item.timestamp || ''} ${item.device_ip || ''} ${item.avg_ph || item.ph || ''} ${item.temperature || item.temp || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });
}

function renderSensorTableRows(items, isRawLogs = false) {
  const tbody = document.getElementById('sensorTableBody');
  const headers = document.getElementById('sensorTableHeaders');
  const countInfo = document.getElementById('tableRecordCountInfo');

  if (!tbody) return;
  tbody.innerHTML = '';

  if (headers) {
    if (isRawLogs) {
      headers.innerHTML = `
        <th>WAKTU</th>
        <th>SUHU (°C)</th>
        <th>UDARA (%)</th>
        <th>PH AIR</th>
        <th>DEBIT AIR (L/MIN)</th>
        <th>STATUS</th>
      `;
    } else {
      const periodLabel = appState.period === 'weekly' ? 'PERIODE MINGGU' : (appState.period === 'monthly' ? 'PERIODE BULAN' : 'TANGGAL');
      headers.innerHTML = `
        <th>${periodLabel}</th>
        <th>SUHU RATA-RATA</th>
        <th>KELEMBAPAN</th>
        <th>PH AIR</th>
        <th>DEBIT AIR (L/MIN)</th>
        <th>STATUS</th>
      `;
    }
  }

  if (isRawLogs) {
    // Mode Data MySQL (sensor_logs)
    if (countInfo) countInfo.innerText = `Menampilkan ${items.length} Data MySQL (sensor_logs)`;

    if (items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-center py-10 text-slate-400 font-medium"><i data-lucide="database" class="w-8 h-8 mx-auto mb-2 text-slate-300 stroke-1"></i>Belum ada data di tabel sensor_logs.<br><span class="text-xs text-slate-400 font-normal">Pastikan Arduino UNO Q berjalan dan terhubung.</span></td></tr>`;
      if (window.lucide) lucide.createIcons();
      return;
    }

    const th = appState.thresholds || { phMin: 5.5, phMax: 6.5, humMin: 55, humMax: 75, tempMin: 20, tempMax: 28 };
    const tMin = Number(th.tempMin ?? 20), tMax = Number(th.tempMax ?? 28);
    const hMin = Number(th.humMin ?? 55), hMax = Number(th.humMax ?? 75);
    const pMin = Number(th.phMin ?? 5.5), pMax = Number(th.phMax ?? 6.5);

    items.forEach(row => {
      const tr = document.createElement('tr');
      const rawDate = row.created_at || row.timestamp;
      const timeStr = rawDate ? (new Date(rawDate).toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }) + ' ' + new Date(rawDate).toLocaleTimeString('id-ID')) : '-';

      const tempNum = Number(row.temperature !== undefined ? row.temperature : (row.temp || 0));
      const humidNum = Number(row.humidity || 0);
      const phNum = Number(row.ph || 7.0);
      const flowNum = Number(row.flow_rate || 0);

      const badTemp = tempNum < tMin || tempNum > tMax;
      const badHum = humidNum < hMin || humidNum > hMax;
      const badPh = phNum < pMin || phNum > pMax;
      const badFlow = flowNum <= 0.05;

      const reasons = [];
      if (badTemp) reasons.push('Suhu');
      if (badHum) reasons.push('Kelembapan');
      if (badPh) reasons.push('pH');
      if (badFlow) reasons.push('Air Mati');

      const statusLabel = reasons.length > 0 ? 'Bahaya' : 'Aman';
      const statusClass = reasons.length > 0 ? 'badge-pill-bahaya' : 'badge-pill-aman';
      const reasonSub = reasons.length > 0
        ? `<div class="text-[10px] font-semibold text-rose-600 mt-0.5">${reasons.join(', ')}</div>`
        : '';

      const tempVal = tempNum.toFixed(1);
      const humidVal = humidNum.toFixed(0);
      const phVal = phNum.toFixed(2);
      const flowVal = flowNum.toFixed(2);

      const badCell = 'inline-block px-2 py-0.5 rounded-md bg-rose-100 text-rose-700 border border-rose-300 font-bold';

      tr.innerHTML = `
        <td class="font-mono text-slate-800 font-medium">${timeStr}</td>
        <td class="font-mono font-semibold"><span class="${badTemp ? badCell : 'text-orange-600'}">${tempVal}°C</span></td>
        <td class="font-mono font-semibold"><span class="${badHum ? badCell : 'text-cyan-700'}">${humidVal}%</span></td>
        <td class="font-mono font-bold"><span class="${badPh ? badCell : 'text-purple-700'}">${phVal}</span></td>
        <td class="font-mono font-semibold"><span class="${badFlow ? badCell : 'text-teal-700'}">${flowVal} L/m</span></td>
        <td>
          <span class="${statusClass} px-3 py-1 rounded-full text-[11px] font-bold">${statusLabel}</span>
          ${reasonSub}
        </td>
      `;
      tbody.appendChild(tr);
    });
    if (window.lucide) lucide.createIcons();

  } else {
    // Mode Rekapitulasi (Harian / Mingguan / Bulanan dari MySQL)
    const periodName = appState.period === 'weekly' ? 'Mingguan' : (appState.period === 'monthly' ? 'Bulanan' : 'Harian');
    if (countInfo) countInfo.innerText = `Menampilkan ${items.length} Periode Rekap ${periodName} (MySQL)`;

    if (items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-center py-12 text-slate-400 font-medium"><i data-lucide="inbox" class="w-10 h-10 mx-auto mb-2 text-slate-300 stroke-1"></i>Belum ada data rekapitulasi ${periodName.toLowerCase()} di database MySQL.<br><span class="text-xs text-slate-400 font-normal">Data akan otomatis terisi saat Arduino UNO Q mulai mengirimkan data sensor.</span></td></tr>`;
      if (window.lucide) lucide.createIcons();
      return;
    }

    items.forEach(row => {
      const tr = document.createElement('tr');
      
      let badgeClass = 'badge-pill-aman';
      if (row.status === 'Sedang') badgeClass = 'badge-pill-sedang';
      if (row.status === 'Bahaya') badgeClass = 'badge-pill-bahaya';

      const dateDisplay = row.display_date || row.date_key || row.date || '-';
      const rangeTempStr = (row.min_temp !== undefined && row.max_temp !== undefined) ? `<span class="text-[10px] text-slate-400 block mt-0.5">${row.min_temp}°C - ${row.max_temp}°C</span>` : '';
      const rangePhStr = (row.min_ph !== undefined && row.max_ph !== undefined) ? `<span class="text-[10px] text-slate-400 block mt-0.5">Min: ${row.min_ph} | Max: ${row.max_ph}</span>` : '';
      const flowPeakStr = (row.peak_flow !== undefined) ? `<span class="text-[10px] text-slate-400 block mt-0.5">Puncak: ${row.peak_flow} L/m</span>` : '';

      tr.innerHTML = `
        <td>
          <div class="font-bold text-slate-800 text-sm">${dateDisplay}</div>
          <span class="text-[10px] text-slate-400 font-mono">${row.total_samples || 1} data</span>
        </td>
        <td>
          <span class="font-mono font-semibold text-orange-600">${Number(row.avg_temp || 0).toFixed(1)}°C</span>
          ${rangeTempStr}
        </td>
        <td>
          <span class="font-mono text-cyan-700 font-semibold">${Number(row.avg_humidity || 0).toFixed(0)}%</span>
        </td>
        <td>
          <span class="font-mono font-bold text-purple-700 bg-purple-50 px-2 py-0.5 rounded">${Number(row.avg_ph || 7.0).toFixed(2)}</span>
          ${rangePhStr}
        </td>
        <td>
          <span class="badge-pill-gerak px-2.5 py-0.5 rounded-full text-[11px] font-semibold font-mono">
            ${Number(row.avg_flow !== undefined ? row.avg_flow : (row.peak_flow || 0)).toFixed(2)} L/m
          </span>
          ${flowPeakStr}
        </td>
        <td>
          <span class="${badgeClass} px-3 py-1 rounded-full text-[11px] font-bold">
            ${row.status || 'Aman'}
          </span>
        </td>
      `;
      tbody.appendChild(tr);
    });
    if (window.lucide) lucide.createIcons();
  }
}

// =========================================================================
// EKSPOR CSV DATA SENSOR & VIEWER
// =========================================================================
function exportCurrentSensorTableCsv() {
  const isRaw = (appState.period === 'realtime');
  const sourceList = isRaw ? (appState.historyList || []) : (appState.recapList || []);
  const filtered = filterSensorData(sourceList, isRaw);
  if (!filtered || filtered.length === 0) {
    alert('Tidak ada data sensor yang sesuai filter untuk diekspor!');
    return;
  }
  const headers = isRaw
    ? ['WAKTU', 'SUHU_C', 'KELEMBAPAN_PCT', 'PH_AIR', 'DEBIT_LPM', 'STATUS', 'DEVICE_IP']
    : ['PERIODE', 'RATA_SUHU_C', 'RATA_KELEMBAPAN_PCT', 'RATA_PH', 'RATA_DEBIT_LPM', 'PUNCAK_DEBIT_LPM', 'STATUS'];

  const csvLines = [headers.join(',')];
  filtered.forEach(r => {
    const rowData = isRaw ? [
      r.created_at || r.timestamp || r.date || '',
      r.temperature !== undefined ? r.temperature : (r.temp || 0),
      r.humidity !== undefined ? r.humidity : 0,
      r.ph !== undefined ? r.ph : 7.0,
      r.flow_rate !== undefined ? r.flow_rate : 0,
      r.status || 'Aman',
      r.device_ip || '192.168.18.63'
    ] : [
      r.display_date || r.date || '',
      r.avg_temp !== undefined ? r.avg_temp : 0,
      r.avg_humidity !== undefined ? r.avg_humidity : 0,
      r.avg_ph !== undefined ? r.avg_ph : 7.0,
      r.avg_flow !== undefined ? r.avg_flow : 0,
      r.peak_flow !== undefined ? r.peak_flow : 0,
      r.status || 'Aman'
    ];
    csvLines.push(rowData.map(val => `"${String(val).replace(/"/g, '""')}"`).join(','));
  });

  const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `Data_Sensor_${appState.period || 'realtime'}_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// =========================================================================
// FITUR HAPUS DATA SENSOR (DUA TAHAP TERPADU DALAM 1 KOTAK MODAL)
// =========================================================================
function openDeleteDataModal() {
  const modal = document.getElementById('modalDeleteSensorData');
  const s1 = document.getElementById('deleteSensorStep1');
  const s2 = document.getElementById('deleteSensorStep2');
  if (s1) s1.classList.remove('hidden');
  if (s2) s2.classList.add('hidden');
  if (modal) {
    modal.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  }
}

function closeDeleteDataModal() {
  const modal = document.getElementById('modalDeleteSensorData');
  if (modal) modal.classList.add('hidden');
}

function showSensorDeleteConfirmStep() {
  const modeEl = document.querySelector('input[name="deleteSensorMode"]:checked');
  const mode = modeEl ? modeEl.value : 'all';
  const deletePhotos = Boolean(document.getElementById('chkDeleteSensorPhotos')?.checked);

  const targetText = document.getElementById('confirmSensorTargetText');
  const photoText = document.getElementById('confirmSensorPhotoText');
  const s1 = document.getElementById('deleteSensorStep1');
  const s2 = document.getElementById('deleteSensorStep2');

  if (targetText) {
    targetText.innerText = (mode === 'all') ? 'Hapus Semua Data Sensor (Kosongkan)' : 'Hapus Data > 7 Hari Terakhir';
  }
  if (photoText) {
    photoText.innerText = deletePhotos ? 'Ikut Dihapus Permanen 🗑️' : 'Tidak Dihapus (Aman) ✅';
    photoText.className = deletePhotos ? 'font-bold text-rose-700' : 'font-bold text-emerald-700';
  }

  if (s1) s1.classList.add('hidden');
  if (s2) {
    s2.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  }
}

function backToSensorDeleteStep1() {
  const s1 = document.getElementById('deleteSensorStep1');
  const s2 = document.getElementById('deleteSensorStep2');
  if (s2) s2.classList.add('hidden');
  if (s1) {
    s1.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  }
}

async function executeDeleteSensorData() {
  const modeEl = document.querySelector('input[name="deleteSensorMode"]:checked');
  const mode = modeEl ? modeEl.value : 'all';
  const deletePhotos = Boolean(document.getElementById('chkDeleteSensorPhotos')?.checked);
  const btnExec = document.getElementById('btnExecuteDeleteData');
  if (btnExec) {
    btnExec.disabled = true;
    btnExec.innerHTML = `<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i> Menghapus...`;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch('/api/delete-sensor-data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode, deletePhotos }),
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    const json = await res.json();
    closeDeleteDataModal();

    if (json.success) {
      triggerWebsiteNotification('Data Berhasil Dihapus 🗑️', json.message || 'Riwayat data sensor telah dibersihkan.', 'success');
      appState.historyList = [];
      appState.recapList = [];
      appState.rawHistory = [];
      renderSensorTableRows([], true);
      loadSensorDataByPeriod();

      if (deletePhotos) {
        loadedPhotosData = [];
        renderPhotosGalleryView();
        const countBadge = document.getElementById('photoGalleryCountBadge');
        if (countBadge) countBadge.innerText = '0 Foto';
        const navBadge = document.getElementById('badgePhotoCount');
        if (navBadge) navBadge.innerText = '0';
        const mobBadge = document.getElementById('badgeMobilePhotoCount');
        if (mobBadge) mobBadge.classList.add('hidden');
      }
    } else {
      triggerWebsiteNotification('Gagal Menghapus Data ⚠️', json.error || 'Terjadi kesalahan saat menghapus data.', 'danger');
    }
  } catch (err) {
    clearTimeout(timeoutId);
    closeDeleteDataModal();
    const errMsg = err.name === 'AbortError' ? 'Permintaan waktu habis (timeout 10 detik).' : err.message;
    triggerWebsiteNotification('Gagal Menghapus Data ⚠️', errMsg, 'danger');
  } finally {
    if (btnExec) {
      btnExec.disabled = false;
      btnExec.innerHTML = `<i data-lucide="trash-2" class="w-3.5 h-3.5"></i> Ya, Hapus Data`;
      if (window.lucide) lucide.createIcons();
    }
  }
}

async function deleteSingleSensorRow(rowId) {
  if (!confirm(`Hapus baris data sensor #${rowId}?`)) return;

  try {
    const res = await fetch('/api/delete-sensor-data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'single', id: rowId })
    });
    const json = await res.json();

    if (json.success) {
      triggerWebsiteNotification('Baris Dihapus 🗑️', `Baris #${rowId} berhasil dihapus dari database.`, 'info');
      if (appState.rawHistory) {
        appState.rawHistory = appState.rawHistory.filter(r => r.id !== rowId);
      }
      if (appState.historyList) {
        appState.historyList = appState.historyList.filter(r => r.id !== rowId);
      }
      renderSensorTableRows(filterSensorData(appState.rawHistory || [], true), true);
    } else {
      triggerWebsiteNotification('Gagal Menghapus ⚠️', json.error || 'Tidak dapat menghapus baris.', 'danger');
    }
  } catch (err) {
    triggerWebsiteNotification('Gagal Menghapus ⚠️', err.message, 'danger');
  }
}

// ---------------------------------------------------------------------------
// HAPUS FOTO SNAPSHOT KAMERA (SINGLE & BULK ALL)
// ---------------------------------------------------------------------------
function openDeletePhotosModal() {
  const m = document.getElementById('modalDeletePhotos');
  const s1 = document.getElementById('deletePhotosStep1');
  const s2 = document.getElementById('deletePhotosStep2');
  if (s1) s1.classList.remove('hidden');
  if (s2) s2.classList.add('hidden');
  if (m) {
    m.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  }
}

function closeDeletePhotosModal() {
  const m = document.getElementById('modalDeletePhotos');
  if (m) m.classList.add('hidden');
}

function showPhotosDeleteConfirmStep() {
  const modeEl = document.querySelector('input[name="deletePhotosMode"]:checked');
  const mode = modeEl ? modeEl.value : 'all';

  const targetText = document.getElementById('confirmPhotosTargetText');
  const s1 = document.getElementById('deletePhotosStep1');
  const s2 = document.getElementById('deletePhotosStep2');

  if (targetText) {
    targetText.innerText = (mode === 'all') ? 'Hapus Semua File Foto (0 Foto)' : 'Hapus Foto > 7 Hari Terakhir';
  }

  if (s1) s1.classList.add('hidden');
  if (s2) {
    s2.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  }
}

function backToPhotosDeleteStep1() {
  const s1 = document.getElementById('deletePhotosStep1');
  const s2 = document.getElementById('deletePhotosStep2');
  if (s2) s2.classList.add('hidden');
  if (s1) {
    s1.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  }
}

async function executeDeletePhotos() {
  const modeEl = document.querySelector('input[name="deletePhotosMode"]:checked');
  const mode = modeEl ? modeEl.value : 'all';
  const btn = document.getElementById('btnExecuteDeletePhotos');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<i data-lucide="loader-2" class="w-3.5 h-3.5 animate-spin"></i> Menghapus...`;
    if (window.lucide) lucide.createIcons();
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch('/api/delete-snapshot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    const json = await res.json();
    closeDeletePhotosModal();

    if (json.success) {
      triggerWebsiteNotification('Foto Dihapus 🗑️', json.message || 'Foto snapshot telah dibersihkan.', 'success');
      if (mode === 'all') {
        loadedPhotosData = [];
      } else {
        const cutoff7d = Date.now() - (7 * 24 * 60 * 60 * 1000);
        loadedPhotosData = (loadedPhotosData || []).filter(p => {
          const ts = new Date(String(p.time || p.tanggal || '').replace(' ', 'T')).getTime();
          return isNaN(ts) || ts >= cutoff7d;
        });
      }
      renderPhotosGalleryView();
      const countBadge = document.getElementById('galleryPhotoTotalBadge');
      if (countBadge) countBadge.innerText = `${loadedPhotosData.length} Foto`;
      const navBadge = document.getElementById('badgePhotoCount');
      if (navBadge) navBadge.innerText = loadedPhotosData.length;
      const mobBadge = document.getElementById('badgeMobilePhotoCount');
      if (mobBadge) {
        mobBadge.innerText = loadedPhotosData.length;
        if (loadedPhotosData.length === 0) mobBadge.classList.add('hidden');
      }
    } else {
      triggerWebsiteNotification('Gagal Menghapus Foto ⚠️', json.error || 'Terjadi kesalahan saat menghapus foto.', 'danger');
    }
  } catch (err) {
    clearTimeout(timeoutId);
    closeDeletePhotosModal();
    const errMsg = err.name === 'AbortError' ? 'Permintaan waktu habis (timeout 10 detik).' : err.message;
    triggerWebsiteNotification('Gagal Menghapus Foto ⚠️', errMsg, 'danger');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `<i data-lucide="trash-2" class="w-3.5 h-3.5"></i> Ya, Hapus Foto`;
      if (window.lucide) lucide.createIcons();
    }
  }
}

async function deleteSingleSnapshot(filename) {
  if (!confirm(`Hapus foto snapshot "${filename}"?`)) return;

  try {
    const res = await fetch('/api/delete-snapshot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename })
    });
    const json = await res.json();

    if (json.success) {
      triggerWebsiteNotification('Foto Dihapus 🗑️', `Foto ${filename} berhasil dihapus.`, 'info');
      loadedPhotosData = loadedPhotosData.filter(p => p.filename !== filename);
      renderPhotosGalleryView();
      const countBadge = document.getElementById('photoGalleryCountBadge');
      if (countBadge) countBadge.innerText = `${loadedPhotosData.length} Foto`;
      const navBadge = document.getElementById('badgePhotoCount');
      if (navBadge) navBadge.innerText = loadedPhotosData.length;
      const mobBadge = document.getElementById('badgeMobilePhotoCount');
      if (mobBadge) {
        mobBadge.innerText = loadedPhotosData.length;
        if (loadedPhotosData.length === 0) mobBadge.classList.add('hidden');
      }
    } else {
      triggerWebsiteNotification('Gagal Menghapus ⚠️', json.error || 'Tidak dapat menghapus foto.', 'danger');
    }
  } catch (err) {
    triggerWebsiteNotification('Gagal Menghapus ⚠️', err.message, 'danger');
  }
}

function setActivePeriod(period) {
  appState.period = period;
  const periodButtons = [
    { id: 'btnPeriodRealtime', period: 'realtime' },
    { id: 'btnPeriodDaily', period: 'daily' },
    { id: 'btnPeriodWeekly', period: 'weekly' },
    { id: 'btnPeriodMonthly', period: 'monthly' }
  ];

  periodButtons.forEach(item => {
    const el = document.getElementById(item.id);
    if (!el) return;
    if (item.period === period) {
      el.className = "period-btn px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 text-white shadow-xs transition cursor-pointer flex items-center gap-1.5";
    } else {
      el.className = "period-btn px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-600 hover:text-slate-900 hover:bg-white/70 transition cursor-pointer flex items-center gap-1.5";
    }
  });
  if (window.lucide) lucide.createIcons();
  loadSensorDataByPeriod();
}

window.setSensorPeriod = setActivePeriod;
window.refreshSensorData = () => loadSensorDataByPeriod();
window.fetchRecapData = () => loadSensorDataByPeriod();

function applySensorFilters() {
  const list = appState.viewMode === 'recap' ? appState.recapData : appState.rawHistory;
  const filtered = filterSensorData(list, appState.viewMode === 'logs');
  renderSensorTableRows(filtered, appState.viewMode === 'logs');
}

function copyTableToClipboard() {
  const list = appState.viewMode === 'recap' ? appState.recapData : appState.rawHistory;
  const filtered = filterSensorData(list, appState.viewMode === 'logs');
  
  if (!filtered || filtered.length === 0) {
    alert('Tidak ada data yang dapat disalin.');
    return;
  }

  const tsvRows = filtered.map(r => {
    const waktu = r.display_date || r.date || (r.timestamp ? new Date(r.timestamp).toLocaleString('id-ID') : '-');
    const suhu = Number(r.avg_temp !== undefined ? r.avg_temp : (r.temp || 0)).toFixed(1);
    const udara = Number(r.avg_humidity !== undefined ? r.avg_humidity : (r.humidity || 0)).toFixed(0);
    const ph = Number(r.avg_ph !== undefined ? r.avg_ph : (r.ph || 7.0)).toFixed(2);
    const debit = Number(r.peak_flow_rate !== undefined ? r.peak_flow_rate : (r.flow_rate || 0)).toFixed(1);
    const status = r.status || (ph < 6.5 || ph > 8.0 ? 'Bahaya' : 'Aman');
    return `${waktu}\t${suhu}\t${udara}\t${ph}\t${debit}\t${status}`;
  });

  const tsvText = tsvRows.join('\n');
  navigator.clipboard.writeText(tsvText).then(() => {
    alert(`📋 ${filtered.length} baris data berhasil disalin ke Clipboard!`);
  }).catch(() => {
    prompt('Salin data teks di bawah ini (Ctrl+C):', tsvText);
  });
}

function initSensorTableControls() {
  const periodIds = ['btnPeriodRealtime', 'btnPeriodDaily', 'btnPeriodWeekly', 'btnPeriodMonthly'];
  const periodMap = {
    'btnPeriodRealtime': 'realtime',
    'btnPeriodDaily': 'daily',
    'btnPeriodWeekly': 'weekly',
    'btnPeriodMonthly': 'monthly'
  };

  periodIds.forEach(id => {
    const btn = document.getElementById(id);
    if (btn) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        setActivePeriod(periodMap[id]);
      });
    }
  });

  const btnRefresh = document.getElementById('btnRefreshData') || document.getElementById('btnRefreshSheets');
  if (btnRefresh) {
    btnRefresh.addEventListener('click', async (e) => {
      e.preventDefault();
      btnRefresh.innerHTML = `<i data-lucide="loader" class="w-3.5 h-3.5 animate-spin text-emerald-600"></i> Memuat...`;
      await loadSensorDataByPeriod();
      btnRefresh.innerHTML = `<i data-lucide="refresh-cw" class="w-3.5 h-3.5 text-emerald-600"></i> Refresh Data`;
      if (window.lucide) lucide.createIcons();
    });
  }

  // Filter Input Listeners
  const searchInput = document.getElementById('filterSearchInput');
  const statusSelect = document.getElementById('filterStatusSelect');
  const dateFrom = document.getElementById('filterDateFrom');
  const dateTo = document.getElementById('filterDateTo');

  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      appState.filter.search = e.target.value;
      applySensorFilters();
    });
  }

  if (statusSelect) {
    statusSelect.addEventListener('change', (e) => {
      appState.filter.status = e.target.value;
      applySensorFilters();
    });
  }

  if (dateFrom) {
    dateFrom.addEventListener('change', (e) => {
      appState.filter.dateFrom = e.target.value;
    });
  }

  if (dateTo) {
    dateTo.addEventListener('change', (e) => {
      appState.filter.dateTo = e.target.value;
    });
  }

  // Tombol Filter & Reset
  const btnApply = document.getElementById('btnApplyFilter');
  if (btnApply) {
    btnApply.addEventListener('click', () => {
      applySensorFilters();
    });
  }

  const btnReset = document.getElementById('btnResetFilter');
  if (btnReset) {
    btnReset.addEventListener('click', () => {
      if (searchInput) searchInput.value = '';
      if (statusSelect) statusSelect.value = 'all';
      if (dateFrom) dateFrom.value = '';
      if (dateTo) dateTo.value = '';
      appState.filter = { search: '', status: 'all', dateFrom: '', dateTo: '' };
      applySensorFilters();
    });
  }

  // Tombol Segarkan MySQL / Sync Sekarang
  const btnForceSync = document.getElementById('btnForceSyncNow');
  if (btnForceSync) {
    btnForceSync.addEventListener('click', async () => {
      btnForceSync.disabled = true;
      btnForceSync.innerHTML = `<i data-lucide="loader" class="w-3 h-3 animate-spin"></i> Memuat...`;
      await fetchRawHistoryData();
      btnForceSync.disabled = false;
      btnForceSync.innerHTML = `<i data-lucide="refresh-cw" class="w-3 h-3"></i> Segarkan MySQL`;
      if (window.lucide) lucide.createIcons();
    });
  }

  // Ekspor CSV
  const btnExport = document.getElementById('btnExportRecapCsv');
  const btnExportDashboard = document.getElementById('btnExportCSV');
  const exportHandler = () => {
    window.location.href = '/api/export-csv';
  };
  if (btnExport) btnExport.addEventListener('click', exportHandler);
  if (btnExportDashboard) btnExportDashboard.addEventListener('click', exportHandler);
}

// ---------------------------------------------------------------------------
// 4. CHART.JS INITIALIZATION (PESTGUARD SENSOR CHARTS)
// ---------------------------------------------------------------------------
let phChart = null;
let flowHumidityChart = null;

function initCharts() {
  const chartOptionsBase = {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    plugins: {
      legend: {
        labels: { color: '#64748b', font: { family: 'sans-serif', size: 11 } }
      },
      tooltip: {
        mode: 'index',
        intersect: false,
        backgroundColor: '#0f172a',
        borderColor: '#334155',
        borderWidth: 1,
        titleColor: '#f8fafc',
        bodyColor: '#cbd5e1'
      }
    },
    scales: {
      x: {
        grid: { color: 'rgba(226, 232, 240, 0.7)' },
        ticks: { color: '#64748b', font: { size: 10 }, maxTicksLimit: 7 }
      },
      y: {
        grid: { color: 'rgba(226, 232, 240, 0.7)' },
        ticks: { color: '#64748b', font: { size: 10 } }
      }
    }
  };

  // 1. Chart pH
  const ctxPh = document.getElementById('phChart');
  if (ctxPh) {
    phChart = new Chart(ctxPh.getContext('2d'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [{
          label: 'Nilai pH Air',
          data: [],
          borderColor: '#9333ea',
          backgroundColor: 'rgba(147, 51, 234, 0.08)',
          borderWidth: 2.2,
          fill: true,
          tension: 0.3,
          pointRadius: 2.5
        }]
      },
      options: {
        ...chartOptionsBase,
        scales: {
          ...chartOptionsBase.scales,
          y: {
            min: 5,
            max: 9,
            grid: { color: 'rgba(226, 232, 240, 0.7)' },
            ticks: { color: '#64748b', stepSize: 0.5 }
          }
        }
      }
    });
  }

  // 2. Chart Debit & Kelembapan
  const ctxFlow = document.getElementById('flowHumidityChart');
  if (ctxFlow) {
    flowHumidityChart = new Chart(ctxFlow.getContext('2d'), {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          {
            label: 'Debit Air (L/min)',
            data: [],
            borderColor: '#0284c7',
            backgroundColor: 'rgba(2, 132, 199, 0.1)',
            borderWidth: 2,
            fill: true,
            tension: 0.3,
            yAxisID: 'yFlow',
            pointRadius: 2
          },
          {
            label: 'Kelembapan Udara (%)',
            data: [],
            borderColor: '#059669',
            borderWidth: 1.8,
            borderDash: [4, 4],
            fill: false,
            tension: 0.3,
            yAxisID: 'yHum',
            pointRadius: 2
          }
        ]
      },
      options: {
        ...chartOptionsBase,
        scales: {
          x: chartOptionsBase.scales.x,
          yFlow: {
            type: 'linear',
            position: 'left',
            title: { display: true, text: 'L/min', color: '#0284c7', font: { size: 10 } },
            grid: { color: 'rgba(226, 232, 240, 0.7)' },
            ticks: { color: '#0284c7' }
          },
          yHum: {
            type: 'linear',
            position: 'right',
            min: 0,
            max: 100,
            title: { display: true, text: '% RH', color: '#059669', font: { size: 10 } },
            grid: { drawOnChartArea: false },
            ticks: { color: '#059669' }
          }
        }
      }
    });
  }
}

function updateCharts(data) {
  const timeLabel = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const maxPoints = 20;

  if (phChart) {
    phChart.data.labels.push(timeLabel);
    phChart.data.datasets[0].data.push(data.ph);
    if (phChart.data.labels.length > maxPoints) {
      phChart.data.labels.shift();
      phChart.data.datasets[0].data.shift();
    }
    phChart.update();
  }

  if (flowHumidityChart) {
    flowHumidityChart.data.labels.push(timeLabel);
    flowHumidityChart.data.datasets[0].data.push(data.flow_rate);
    flowHumidityChart.data.datasets[1].data.push(data.humidity);
    if (flowHumidityChart.data.labels.length > maxPoints) {
      flowHumidityChart.data.labels.shift();
      flowHumidityChart.data.datasets[0].data.shift();
      flowHumidityChart.data.datasets[1].data.shift();
    }
    flowHumidityChart.update();
  }
}

// ---------------------------------------------------------------------------
// 5. UPDATE DASBOR KPI CARDS (MATCHING SCREENSHOT 2)
// ---------------------------------------------------------------------------
function updateDashboardUI(data) {
  if (!data) return;
  const th = appState.thresholds || { phMin: 5.5, phMax: 6.5, humMin: 55, humMax: 75, tempMin: 20, tempMax: 28 };
  const tMin = Number(th.tempMin ?? 20);
  const tMax = Number(th.tempMax ?? 28);
  const hMin = Number(th.humMin ?? 55);
  const hMax = Number(th.humMax ?? 75);
  const pMin = Number(th.phMin ?? 5.5);
  const pMax = Number(th.phMax ?? 6.5);

  // 1. Suhu
  const elTemp = document.getElementById('tempDisplay');
  const elTempBadge = document.getElementById('tempStatusBadge');
  if (data.temp !== null && data.temp !== undefined) {
    const tempVal = Number(data.temp);
    if (elTemp) elTemp.innerText = `${tempVal.toFixed(1)}°C`;
    if (elTempBadge) {
      const ok = tempVal >= tMin && tempVal <= tMax;
      elTempBadge.innerText = ok ? `Aman (${tMin} - ${tMax}°C)` : `Di Luar Batas (${tMin} - ${tMax}°C)`;
      elTempBadge.className = ok
        ? 'px-4 py-1 text-[11px] rounded-full bg-emerald-50 text-emerald-700 font-semibold border border-emerald-200'
        : 'px-4 py-1 text-[11px] rounded-full bg-rose-50 text-rose-700 font-semibold border border-rose-200';
    }
  } else {
    if (elTemp) elTemp.innerText = `-- °C`;
    if (elTempBadge) elTempBadge.innerText = `Batas: ${tMin} - ${tMax}°C`;
  }

  // 2. Kelembapan Udara (DHT22)
  const elHum = document.getElementById('humidityDisplay');
  const elHumBadge = document.getElementById('humidityStatusBadge');
  if (data.humidity !== null && data.humidity !== undefined) {
    const humVal = Number(data.humidity);
    if (elHum) elHum.innerText = `${humVal.toFixed(0)}%`;
    if (elHumBadge) {
      const ok = humVal >= hMin && humVal <= hMax;
      elHumBadge.innerText = ok ? `Aman (${hMin} - ${hMax}%)` : `Di Luar Batas (${hMin} - ${hMax}%)`;
      elHumBadge.className = ok
        ? 'px-4 py-1 text-[11px] rounded-full bg-emerald-50 text-emerald-700 font-semibold border border-emerald-200'
        : 'px-4 py-1 text-[11px] rounded-full bg-rose-50 text-rose-700 font-semibold border border-rose-200';
    }
  } else {
    if (elHum) elHum.innerText = `-- %`;
    if (elHumBadge) elHumBadge.innerText = `Batas: ${hMin} - ${hMax}%`;
  }

  // 3. Status Risiko Hama & Kualitas Air (Red / Green Card)
  const riskCard = document.getElementById('riskCardHighlight');
  const riskTitle = document.getElementById('riskTitleDisplay');
  const riskDesc = document.getElementById('riskDescDisplay');

  if (data.ph !== null && data.ph !== undefined) {
    const phVal = Number(data.ph);
    const isPhDangerous = phVal < pMin || phVal > pMax;

    if (riskCard && riskTitle && riskDesc) {
      if (isPhDangerous) {
        riskCard.className = "sipetik-risk-card p-5 flex flex-col items-center justify-between text-center min-h-[160px] bg-gradient-to-br from-rose-700 to-red-800 text-white shadow-md";
        riskTitle.innerText = "PERLU PERHATIAN";
        riskDesc.innerText = `pH ${phVal.toFixed(2)} di luar batas (${pMin} - ${pMax})`;
      } else {
        riskCard.className = "sipetik-risk-card p-5 flex flex-col items-center justify-between text-center min-h-[160px] bg-gradient-to-br from-emerald-600 to-teal-700 text-white shadow-md";
        riskTitle.innerText = "KONDISI AMAN";
        riskDesc.innerText = `Semua dalam batas aman`;
      }
    }
  } else {
    if (riskCard && riskTitle && riskDesc) {
      riskCard.className = "sipetik-risk-card p-5 flex flex-col items-center justify-between text-center min-h-[160px] bg-gradient-to-br from-slate-600 to-slate-700 text-white shadow-md";
      riskTitle.innerText = "SIAGA SENSOR";
      riskDesc.innerText = "Menunggu Koneksi Sistem...";
    }
  }

  // 4. pH Air
  const elPh = document.getElementById('phDisplay');
  const elPhBadge = document.getElementById('phStatusBadge');
  if (data.ph !== null && data.ph !== undefined) {
    const phVal = Number(data.ph);
    if (elPh) elPh.innerText = phVal.toFixed(2);
    if (elPhBadge) {
      const ok = phVal >= pMin && phVal <= pMax;
      elPhBadge.innerText = ok ? `Aman (${pMin} - ${pMax})` : `Di Luar Batas (${pMin} - ${pMax})`;
      elPhBadge.className = ok
        ? 'px-4 py-1 text-[11px] rounded-full bg-emerald-50 text-emerald-700 font-semibold border border-emerald-200'
        : 'px-4 py-1 text-[11px] rounded-full bg-rose-50 text-rose-700 font-semibold border border-rose-200';
    }
  } else {
    if (elPh) elPh.innerText = `--`;
    if (elPhBadge) elPhBadge.innerText = `Batas: ${pMin} - ${pMax}`;
  }

  // 5. Debit Air
  const elFlow = document.getElementById('flowRateDisplay');
  const elFlowBadge = document.getElementById('flowStatusBadge');
  if (data.flow_rate !== null && data.flow_rate !== undefined) {
    const flowVal = Number(data.flow_rate);
    if (elFlow) elFlow.innerHTML = `${flowVal.toFixed(2)} <span class="text-xs font-normal text-slate-400">L/m</span>`;
    if (elFlowBadge) {
      if (flowVal > 0) {
        elFlowBadge.innerText = 'Mengalir';
        elFlowBadge.className = 'px-4 py-1 text-[11px] rounded-full bg-teal-50 text-teal-700 font-semibold border border-teal-200';
      } else {
        elFlowBadge.innerText = 'Siaga';
        elFlowBadge.className = 'px-4 py-1 text-[11px] rounded-full bg-slate-100 text-slate-500 font-medium';
      }
    }
  } else {
    if (elFlow) elFlow.innerHTML = `0.00 <span class="text-xs font-normal text-slate-400">L/m</span>`;
    if (elFlowBadge) elFlowBadge.innerText = `Siaga`;
  }

  // 5.5. Update Status Kamera ArduCAM / OV
  const camStatusEl = document.getElementById('camCardStatus');
  if (camStatusEl) {
    if (appState.isCameraStreaming) {
      camStatusEl.innerText = 'STREAMING';
      camStatusEl.className = 'text-2xl font-black text-rose-600 uppercase my-1';
    } else if (data.cam_ok !== false) {
      camStatusEl.innerText = data.cam_type === 'ARDUCAM_8PIN' ? 'ARDUCAM OK' : 'KAMERA SIAP';
      camStatusEl.className = 'text-2xl font-black text-emerald-600 uppercase my-1';
    } else {
      camStatusEl.innerText = 'STANDBY';
      camStatusEl.className = 'text-2xl font-black text-slate-500 uppercase my-1';
    }
  }

  // Update banner timestamp
  const elBannerTime = document.getElementById('lastUpdatedNotice');
  if (elBannerTime) {
    elBannerTime.innerText = `Update terakhir: ${new Date().toLocaleTimeString('id-ID')}`;
  }

  // Update grafik jika data valid
  if (data.ph !== null) {
    updateCharts(data);
  }

  // 6. Update Panel Peringatan Sistem & Rekomendasi Pintar (Di Bawah Grafik)
  const elAlertTitle = document.getElementById('alertBoxTitle');
  const elAlertDesc = document.getElementById('alertBoxDesc');
  const elRiskBadge = document.getElementById('riskBadge');
  const elSmartRec = document.getElementById('aiSmartRecommendation');

  if (data.ph !== null && data.ph !== undefined) {
    const phVal = Number(data.ph);
    const tempVal = Number(data.temp || 26);
    const humVal = Number(data.humidity || 65);
    const flowVal = Number(data.flow_rate || 0);

    let isWarning = false;
    let warnMsg = '';
    let recMsg = '';

    if (phVal < 6.0) {
      isWarning = true;
      warnMsg = `pH air terdeteksi ${phVal.toFixed(2)} (Asam). Risiko keracunan aluminium & defisiensi fosfor pada perakaran.`;
      recMsg = `Taburkan kapur pertanian dolomit 150-250 kg/ha dan alirkan air baru untuk menaikkan pH ke batas aman 6.5.`;
    } else if (phVal > 7.8) {
      isWarning = true;
      warnMsg = `pH air terdeteksi ${phVal.toFixed(2)} (Alkalin/Basa). Penyerapan mikronutrien seng & besi dapat terganggu.`;
      recMsg = `Gunakan kompos matang atau asam humat untuk menormalkan tingkat keasaman tanah sawah.`;
    } else if (humVal > 82) {
      isWarning = true;
      warnMsg = `Kelembapan sangat tinggi (${humVal.toFixed(0)}%). Spora jamur blas (Pyricularia oryzae) berpotensi berkembang pesat.`;
      recMsg = `Pastikan sirkulasi udara kanopi lancar dan kurangi pemupukan nitrogen (Urea) berlebih saat cuaca basah.`;
    } else {
      warnMsg = `Seluruh parameter sensor (pH ${phVal.toFixed(2)}, Suhu ${tempVal.toFixed(1)}°C, Kelembapan ${humVal.toFixed(0)}%) berada pada rentang ideal. Tidak ada ancaman stres air.`;
      recMsg = `Kondisi sawah sangat mendukung fotosintesis tanaman. Pertahankan debit sirkulasi air ${flowVal > 0 ? flowVal.toFixed(1) : '3.5'} L/m untuk aerasi akar.`;
    }

    if (elAlertTitle) {
      elAlertTitle.innerText = isWarning ? 'PERINGATAN KONDISI SENSOR' : 'STATUS SENSOR NORMAL';
      elAlertTitle.className = isWarning ? 'text-xs font-bold text-amber-900 uppercase tracking-wider' : 'text-xs font-bold text-emerald-900 uppercase tracking-wider';
    }
    if (elAlertDesc) elAlertDesc.innerText = warnMsg;
    if (elRiskBadge) {
      elRiskBadge.innerText = isWarning ? 'Risiko: Waspada' : 'Risiko: Rendah';
      elRiskBadge.className = isWarning 
        ? 'text-xs px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800 font-semibold' 
        : 'text-xs px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-semibold';
    }
    if (elSmartRec) {
      elSmartRec.innerHTML = `💡 <strong>Rekomendasi Pintar:</strong> ${recMsg}`;
    }
  }

  // Evaluasi ambang batas aman dan kirim notifikasi website jika melampaui batas
  checkThresholdsAndAlert(data);
}

// Rekam data ke backend server /api/record HANYA saat data riil diterima dari ESP32
let _lastRecordTimestamp = 0;
function postToDailyRecapBackend(data) {
  if (!data || data.ph === null || data.ph === undefined) return;
  const now = Date.now();
  if (now - _lastRecordTimestamp < 5000) return;
  _lastRecordTimestamp = now;

  fetch('/api/record', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ph: data.ph,
      temp: data.temp,
      humidity: data.humidity,
      flow_rate: data.flow_rate
    })
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// 6. ESP32 WI-FI POLLING & KONEKSI (ANTI-FLICKER & SEQUENTIAL POLLING)
// ---------------------------------------------------------------------------
let _prevConnectionState = null;
let _manualConnectAttempt = false;
let _offlinePollCount = 0;
let _isPollingInFlight = false;
const OFFLINE_GRACE_THRESHOLD = 4; // Butuh 4x gagal berturut-turut sebelum divonis Disconnect

function setConnectionStatus(isOnline, ip) {
  const dot = document.getElementById('statusDot');
  const text = document.getElementById('statusText');
  const banner = document.getElementById('connNoticeText');

  if (isOnline) {
    _offlinePollCount = 0;
    appState.isConnected = true;

    if (dot) dot.className = 'status-dot active';
    if (text) text.innerText = `Arduino UNO Q Online`;
    if (banner) {
      banner.innerText = `Terhubung ke Arduino UNO Q di IP ${ip} (ArduCAM 5MP OV5642 & Sensor Aktif)`;
    }

    if (_prevConnectionState !== true) {
      _prevConnectionState = true;
      _manualConnectAttempt = false;
      triggerWebsiteNotification(
        'Koneksi Arduino UNO Q Berhasil! 🟢',
        `Berhasil terhubung ke Arduino UNO Q di IP ${ip}. Pembacaan sensor pH, Suhu, dan Kelembapan telah aktif.`,
        'success'
      );
    }
  } else {
    _offlinePollCount++;

    // Jika sebelumnya sudah ONLINE, jangan langsung lompat ke Offline karena 1-3 packet drop sesaat!
    if (_prevConnectionState === true && _offlinePollCount < OFFLINE_GRACE_THRESHOLD) {
      return; // Pertahankan status Online (Anti-Flicker / Anti-Lompat Disconnect)
    }

    appState.isConnected = false;
    if (dot) dot.className = 'status-dot inactive';
    if (text) text.innerText = `Arduino UNO Q Offline`;
    if (banner) {
      banner.innerText = `Mencoba menghubungkan ke Arduino UNO Q di IP ${ip}...`;
    }

    if (_prevConnectionState === true && _offlinePollCount >= OFFLINE_GRACE_THRESHOLD) {
      // Benar-benar putus setelah 4x percobaan berturut-turut gagal
      _prevConnectionState = false;
      triggerWebsiteNotification(
        'Koneksi Arduino UNO Q Terputus! 🔴',
        `Komunikasi ke Arduino UNO Q (${ip}) terhenti. Sistem sedang mencoba menghubungkan kembali...`,
        'danger'
      );
    } else if (_manualConnectAttempt && _offlinePollCount >= 2) {
      // User sengaja menekan tombol "Hubungkan" dan gagal setelah 2x coba
      _manualConnectAttempt = false;
      triggerWebsiteNotification(
        'Gagal Menghubungkan ke Arduino UNO Q ⚠️',
        `Tidak dapat menghubungi IP ${ip}. Pastikan Arduino UNO Q sudah menyala, cek IP pada layar LCD, dan pastikan satu jaringan Wi-Fi.`,
        'danger'
      );
    }
  }
}

async function pollEsp32Data() {
  let rawIp = appState.espIp;
  if (!rawIp || _isPollingInFlight) return;

  // Normalisasi IP jika user memasukkan port (misal 172.18.0.2:8080 atau 172.18.0.2:8000)
  rawIp = rawIp.replace(/^https?:\/\//, '').replace(/\/.*$/, '').trim();
  let host = rawIp;
  let customPort = null;
  if (rawIp.includes(':')) {
    const parts = rawIp.split(':');
    host = parts[0];
    customPort = parts[1];
  }

  // Jika frame kamera sedang didownload saat ini, tunda 120ms agar tidak tabrakan socket di ESP32
  if (appState.isCameraFrameInFlight) {
    if (appState.pollIntervalId) clearTimeout(appState.pollIntervalId);
    appState.pollIntervalId = setTimeout(pollEsp32Data, 120);
    return;
  }

  _isPollingInFlight = true;
  try {
    let data = null;
    let fetched = false;
    const tStart = Date.now();

    // 1. Prioritaskan server backend proxy Node.js (/api/esp-data) agar 100% bebas blokir browser / CORS
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 2000);
      const resProxy = await fetch(`/api/esp-data?ip=${encodeURIComponent(host)}${customPort ? '&port=' + customPort : ''}`, {
        signal: controller.signal,
        cache: 'no-store'
      });
      clearTimeout(timeoutId);

      if (resProxy.ok) {
        const proxyJson = await resProxy.json();
        if (proxyJson && (proxyJson.success || proxyJson.ph !== undefined)) {
          data = proxyJson.data || proxyJson;
          if (data.ip && data.ip !== host && !data.ip.startsWith('172.')) {
            host = data.ip;
            appState.espIp = data.ip;
            const topNavInput = document.getElementById('topNavIpInput');
            const settingsInput = document.getElementById('settingsEspIp');
            if (topNavInput) topNavInput.value = data.ip;
            if (settingsInput) settingsInput.value = data.ip;
          }
          fetched = true;
        }
      }
    } catch (e) {}

    // 2. Direct fetch fallback ke port kustom/8080/80 jika proxy lokal belum siap
    if (!fetched) {
      const portsToTry = customPort ? [customPort, '8080', '80'] : ['8080', '80'];
      for (const p of portsToTry) {
        if (fetched) break;
        try {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 1200);
          const res = await fetch(`http://${host}:${p}/data`, {
            signal: controller.signal,
            cache: 'no-store'
          });
          clearTimeout(timeoutId);
          if (res.ok) {
            data = await res.json();
            fetched = true;
            break;
          }
        } catch (e) {}
      }
    }

    if (fetched && data) {
      setConnectionStatus(true, host);
      appState.currentData = { ...appState.currentData, ...data };
      updateDashboardUI(appState.currentData);
      postToDailyRecapBackend(appState.currentData);
    } else if (!appState.isCameraStreaming) {
      // Hanya naikkan hitungan offline jika kamera tidak sedang aktif menerima frame
      setConnectionStatus(false, host);
    }
  } catch (err) {
    if (!appState.isCameraStreaming) {
      setConnectionStatus(false, host);
    }
  } finally {
    _isPollingInFlight = false;
    // Jadwalkan poll berikutnya HANYA setelah poll ini selesai (3.5s saat kamera aktif, 2.5s saat normal)
    if (appState.pollIntervalId) clearTimeout(appState.pollIntervalId);
    const nextDelay = appState.isCameraStreaming ? 3500 : (appState.pollFrequencyMs || 2500);
    appState.pollIntervalId = setTimeout(pollEsp32Data, nextDelay);
  }
}

function startPolling() {
  if (appState.pollIntervalId) {
    clearTimeout(appState.pollIntervalId);
    clearInterval(appState.pollIntervalId);
  }
  pollEsp32Data();
}

function initIpControls() {
  const topNavInput = document.getElementById('topNavIpInput');
  const btnTopNavConnect = document.getElementById('btnTopNavWifiConnect');
  const settingsInput = document.getElementById('settingsEspIp');
  const btnAutoDiscover = document.getElementById('btnSettingsAutoDiscover');

  if (topNavInput) topNavInput.value = appState.espIp;
  if (settingsInput) settingsInput.value = appState.espIp;

  const updateIp = (newIp, isManual = false) => {
    newIp = newIp.trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
    if (!newIp) return;
    appState.espIp = newIp;
    localStorage.setItem('pestguard_esp32_ip', newIp);
    localStorage.setItem('aquasense_esp32_ip', newIp);
    if (topNavInput) topNavInput.value = newIp;
    if (settingsInput) settingsInput.value = newIp;

    if (isManual) {
      _manualConnectAttempt = true;
      _offlinePollCount = 0;
      triggerWebsiteNotification(
        'Menghubungkan ke Sistem...',
        `Mencoba menyambungkan ke http://${newIp}/data...`,
        'info'
      );
    }
    startPolling();
  };

  if (btnTopNavConnect && topNavInput) {
    btnTopNavConnect.addEventListener('click', () => updateIp(topNavInput.value, true));
    topNavInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') updateIp(topNavInput.value, true);
    });
  }

  if (settingsInput) {
    settingsInput.addEventListener('change', () => updateIp(settingsInput.value, true));
  }

  if (btnAutoDiscover) {
    btnAutoDiscover.addEventListener('click', async () => {
      btnAutoDiscover.innerText = '🔍 Memindai Jaringan Lokal...';
      triggerWebsiteNotification(
        'Memindai Jaringan Wi-Fi 🔍',
        'Mencari perangkat sistem di seluruh rentang subnet lokal...',
        'info'
      );

      try {
        const res = await fetch('/api/discover');
        const data = await res.json();
        if (data.found && data.ip) {
          updateIp(data.ip, true);
          triggerWebsiteNotification(
            'Perangkat Sistem Ditemukan! 🟢',
            `Ditemukan perangkat sistem di IP: ${data.ip}. Menghubungkan secara otomatis...`,
            'success'
          );
        } else {
          triggerWebsiteNotification(
            'Perangkat Sistem Belum Ditemukan ⚠️',
            'Tidak ada perangkat sistem yang merespons di subnet saat ini. Pastikan perangkat sudah menyala dan terhubung ke Wi-Fi yang sama.',
            'warning'
          );
        }
      } catch (e) {
        triggerWebsiteNotification(
          'Gagal Auto-Discover',
          e.message || 'Terjadi kesalahan saat memindai jaringan lokal.',
          'danger'
        );
      } finally {
        btnAutoDiscover.innerHTML = '<i data-lucide="search" class="w-4 h-4"></i> Auto-Discover IP di Jaringan Lokal';
        if (window.lucide) lucide.createIcons();
      }
    });
  }

  // Tombol Reset Meter Volume
  const btnResetVolume = document.getElementById('btnResetVolume');
  if (btnResetVolume) {
    btnResetVolume.addEventListener('click', async () => {
      if (confirm('Reset total volume akumulasi ke 0 Liter?')) {
        appState.currentData.total_liters = 0.0;
        updateDashboardUI(appState.currentData);
        try {
          await fetch(`http://${appState.espIp}/control?var=reset_volume&val=1`);
        } catch (e) {}
      }
    });
  }
}

// ---------------------------------------------------------------------------
// 8. LIVE CAMERA STREAM OV3660 & TUNING CONTROLS (SELF-CLOCKED ANTI-DISCONNECT ENGINE)
// ---------------------------------------------------------------------------
function initLiveCameraModule() {
  const btnToggleLive = document.getElementById('btnToggleLiveCamera');
  const btnToggleLiveText = document.getElementById('btnToggleLiveText');
  const btnSnapPhoto = document.getElementById('btnSnapPhoto');
  const leafPreview = document.getElementById('leafImagePreview');
  const placeholder = document.getElementById('viewfinderPlaceholder');
  const liveBadge = document.getElementById('liveStreamBadge');
  const fpsBadge = document.getElementById('liveFpsBadge');

  let isLive = false;
  let nextFrameTimer = null;
  let frameWatchdogTimer = null;
  let activeCapturePort = 'proxy';
  let port81FailCount = 0;
  let lastFrameSuccessTime = 0;
  let smoothedFps = 0;
  let frameBuffer = new Image();

  function clearStreamTimers() {
    if (nextFrameTimer) {
      clearTimeout(nextFrameTimer);
      nextFrameTimer = null;
    }
    if (frameWatchdogTimer) {
      clearTimeout(frameWatchdogTimer);
      frameWatchdogTimer = null;
    }
  }

  function stopStream() {
    isLive = false;
    appState.isCameraStreaming = false;
    appState.isCameraFrameInFlight = false;
    clearStreamTimers();

    if (frameBuffer) {
      frameBuffer.onload = null;
      frameBuffer.onerror = null;
      frameBuffer.src = '';
    }
    if (leafPreview) {
      leafPreview.src = '';
      leafPreview.style.opacity = '0';
    }
    if (placeholder) placeholder.classList.remove('hidden');
    if (liveBadge) liveBadge.classList.add('hidden');
    if (fpsBadge) fpsBadge.classList.add('hidden');
    if (btnToggleLiveText) btnToggleLiveText.innerText = '🔴 Hidupkan Kamera Live';
    if (btnToggleLive) {
      btnToggleLive.className = 'px-3.5 py-2 bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs rounded-xl transition flex items-center gap-1.5 shadow-sm';
    }
  }

  function requestNextFrame() {
    if (!isLive) return;
    const ip = appState.espIp;
    if (!ip) return;

    clearStreamTimers();
    appState.isCameraFrameInFlight = true;
    const reqStart = Date.now();

    // Watchdog 3.5 detik: jika 1 paket Wi-Fi sibuk, lanjut ambil frame berikutnya
    frameWatchdogTimer = setTimeout(() => {
      if (!isLive) return;
      appState.isCameraFrameInFlight = false;
      frameBuffer.onload = null;
      frameBuffer.onerror = null;
      frameBuffer.src = '';
      nextFrameTimer = setTimeout(requestNextFrame, 200);
    }, 3500);

    frameBuffer = new Image();
    frameBuffer.onload = () => {
      clearStreamTimers();
      appState.isCameraFrameInFlight = false;
      if (!isLive) return;

      // Tampilkan frame yang sudah utuh di memori ke layar (Zero Blinking!)
      if (leafPreview) {
        leafPreview.src = frameBuffer.src;
        leafPreview.style.opacity = '1';
      }
      if (placeholder) placeholder.classList.add('hidden');

      setConnectionStatus(true, ip);

      const now = Date.now();
      if (lastFrameSuccessTime > 0) {
        const instFps = 1000 / Math.max(40, now - lastFrameSuccessTime);
        smoothedFps = smoothedFps === 0 ? instFps : (smoothedFps * 0.7 + instFps * 0.3);
      }
      lastFrameSuccessTime = now;

      if (fpsBadge) {
        const fpsVal = Math.max(1, Math.min(25, Math.round(smoothedFps || 4)));
        fpsBadge.innerText = `🔴 LIVE (${fpsVal} FPS)`;
      }

      nextFrameTimer = setTimeout(requestNextFrame, 120);
    };

    frameBuffer.onerror = () => {
      clearStreamTimers();
      appState.isCameraFrameInFlight = false;
      if (!isLive) return;
      nextFrameTimer = setTimeout(requestNextFrame, 300);
    };

    const cleanHost = String(ip).replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    frameBuffer.src = `/api/unoq-stream?ip=${encodeURIComponent(cleanHost)}&t=${reqStart}`;
  }

  function startStream() {
    clearStreamTimers();
    isLive = true;
    appState.isCameraStreaming = true;
    activeCapturePort = 'proxy';
    port81FailCount = 0;
    lastFrameSuccessTime = 0;
    smoothedFps = 0;

    if (btnToggleLiveText) btnToggleLiveText.innerText = '⏸️ Hentikan Kamera Live';
    if (btnToggleLive) {
      btnToggleLive.className = 'px-3.5 py-2 bg-amber-600 hover:bg-amber-500 text-white font-bold text-xs rounded-xl transition flex items-center gap-1.5 shadow-sm';
    }
    if (liveBadge) liveBadge.classList.remove('hidden');
    if (fpsBadge) {
      fpsBadge.classList.remove('hidden');
      fpsBadge.innerText = 'Menghubungkan...';
    }

    requestNextFrame();
  }

  if (btnToggleLive) {
    btnToggleLive.addEventListener('click', () => {
      if (isLive) stopStream();
      else startStream();
    });
  }

  if (btnSnapPhoto) {
    btnSnapPhoto.addEventListener('click', async () => {
      const ip = appState.espIp || '192.168.18.63';
      const cleanHost = String(ip).replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
      const origHtml = btnSnapPhoto.innerHTML;
      btnSnapPhoto.disabled = true;
      btnSnapPhoto.innerHTML = '<i data-lucide="loader" class="w-3.5 h-3.5 animate-spin"></i> Mengambil...';
      if (window.lucide) lucide.createIcons();

      try {
        const res = await fetch('/api/capture-snapshot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ip: cleanHost })
        });
        const data = await res.json();
        if (data.success && data.url) {
          if (leafPreview) {
            leafPreview.src = `${data.url}?t=${Date.now()}`;
            leafPreview.style.opacity = '1';
          }
          if (placeholder) placeholder.classList.add('hidden');
          setConnectionStatus(true, cleanHost);
          if (typeof loadPhotosGallery === 'function') loadPhotosGallery();
        } else {
          if (leafPreview) {
            leafPreview.src = `/api/unoq-stream?ip=${encodeURIComponent(cleanHost)}&t=${Date.now()}`;
            leafPreview.style.opacity = '1';
          }
          if (placeholder) placeholder.classList.add('hidden');
        }
      } catch (e) {
        if (leafPreview) {
          leafPreview.src = `/api/unoq-stream?ip=${encodeURIComponent(cleanHost)}&t=${Date.now()}`;
          leafPreview.style.opacity = '1';
        }
        if (placeholder) placeholder.classList.add('hidden');
      } finally {
        btnSnapPhoto.disabled = false;
        btnSnapPhoto.innerHTML = origHtml;
        if (window.lucide) lucide.createIcons();
      }
    });
  }

  // Live Camera Tuning Controls (/api/cam-control?var=...&val=...)
  async function sendCameraControl(variable, val) {
    const ip = appState.espIp || '192.168.18.63';
    try {
      await fetch(`/api/cam-control?ip=${encodeURIComponent(ip)}&var=${encodeURIComponent(variable)}&val=${encodeURIComponent(val)}`);
    } catch (e) {
      console.warn(`Gagal kirim ${variable}=${val}:`, e.message);
    }
  }

  // Restore & listen camera settings with localStorage + Firebase persistence
  document.querySelectorAll('.cam-ctrl-select').forEach(sel => {
    const v = sel.getAttribute('data-cam-var');
    const saved = localStorage.getItem(`cam_setting_${v}`);
    if (saved !== null) {
      sel.value = saved;
    }
    sel.addEventListener('change', () => {
      localStorage.setItem(`cam_setting_${v}`, sel.value);
      sendCameraControl(v, sel.value);
      if (typeof window.saveAllUiPrefsNow === 'function') window.saveAllUiPrefsNow();
    });
  });

  document.querySelectorAll('.cam-ctrl-range').forEach(range => {
    const v = range.getAttribute('data-cam-var');
    const saved = localStorage.getItem(`cam_setting_${v}`);
    if (saved !== null) {
      range.value = saved;
      const badge = document.getElementById(`val_${v}`);
      if (badge) badge.innerText = saved;
    }
    const badge = document.getElementById(`val_${v}`);
    range.addEventListener('input', () => {
      if (badge) badge.innerText = range.value;
    });
    range.addEventListener('change', () => {
      localStorage.setItem(`cam_setting_${v}`, range.value);
      sendCameraControl(v, range.value);
      if (typeof window.saveAllUiPrefsNow === 'function') window.saveAllUiPrefsNow();
    });
  });

  document.querySelectorAll('.cam-ctrl-check').forEach(chk => {
    const v = chk.getAttribute('data-cam-var');
    const saved = localStorage.getItem(`cam_setting_${v}`);
    if (saved !== null) {
      chk.checked = saved === '1' || saved === 'true';
    }
    chk.addEventListener('change', () => {
      localStorage.setItem(`cam_setting_${v}`, chk.checked ? '1' : '0');
      sendCameraControl(v, chk.checked ? 1 : 0);
      if (typeof window.saveAllUiPrefsNow === 'function') window.saveAllUiPrefsNow();
    });
  });

  const btnResetSafe = document.getElementById('btnResetSafeCam');
  if (btnResetSafe) {
    btnResetSafe.addEventListener('click', async () => {
      await sendCameraControl('reset', 0);
      document.querySelectorAll('.cam-ctrl-select').forEach(sel => {
        const v = sel.getAttribute('data-cam-var');
        sel.value = (v === 'qual') ? '2' : '0';
        localStorage.setItem(`cam_setting_${v}`, sel.value);
      });
      document.querySelectorAll('.cam-ctrl-range').forEach(range => {
        const v = range.getAttribute('data-cam-var');
        range.value = '0';
        localStorage.setItem(`cam_setting_${v}`, '0');
        const badge = document.getElementById(`val_${v}`);
        if (badge) badge.innerText = '0';
      });
      document.querySelectorAll('.cam-ctrl-check').forEach(chk => {
        const v = chk.getAttribute('data-cam-var');
        chk.checked = false;
        localStorage.setItem(`cam_setting_${v}`, '0');
      });
      if (typeof window.saveAllUiPrefsNow === 'function') window.saveAllUiPrefsNow();
    });
  }

  const btnTestCapture = document.getElementById('btnTestCaptureSnapshot');
  if (btnTestCapture) {
    btnTestCapture.addEventListener('click', async () => {
      const origHtml = btnTestCapture.innerHTML;
      btnTestCapture.disabled = true;
      btnTestCapture.innerHTML = '<i data-lucide="loader" class="w-4 h-4 animate-spin"></i> Mengambil Foto...';
      if (window.lucide) lucide.createIcons();

      try {
        const ip = appState.espIp || '192.168.18.63';
        const res = await fetch('/api/capture-snapshot', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ip: ip.replace(/^https?:\/\//, '').split('/')[0].split(':')[0] })
        });
        const data = await res.json();
        if (data.success) {
          triggerWebsiteNotification(
            'Foto Snapshot Berhasil Diambil!',
            `Foto baru tersimpan: ${data.filename || ''}. Buka tab Galeri Foto untuk melihat.`,
            'success'
          );
          if (typeof loadPhotosGallery === 'function') loadPhotosGallery();
        } else {
          alert('Gagal mengambil foto: ' + (data.error || 'Timeout'));
        }
      } catch (err) {
        alert('Gagal mengambil foto: ' + err.message);
      } finally {
        btnTestCapture.disabled = false;
        btnTestCapture.innerHTML = origHtml;
        if (window.lucide) lucide.createIcons();
      }
    });
  }

  // Tab Toggle Antara Setting Kamera dan AI Diagnosis
  const tabBtnCam = document.getElementById('tabBtnCamSettings');
  const tabBtnAi = document.getElementById('tabBtnAiDiag');
  const panelCam = document.getElementById('panelCamSettings');
  const panelAi = document.getElementById('panelAiDiag');

  if (tabBtnCam && tabBtnAi && panelCam && panelAi) {
    tabBtnCam.addEventListener('click', () => {
      panelCam.classList.remove('hidden');
      panelAi.classList.add('hidden');
      tabBtnCam.className = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 text-white shadow-xs';
      tabBtnAi.className = 'px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-100 text-slate-600 hover:bg-slate-200';
    });

    tabBtnAi.addEventListener('click', () => {
      panelCam.classList.add('hidden');
      panelAi.classList.remove('hidden');
      tabBtnAi.className = 'px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-600 text-white shadow-xs';
      tabBtnCam.className = 'px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-100 text-slate-600 hover:bg-slate-200';
    });
  }

  // Scan AI Hama Button (Menggunakan Model Roboflow Workflow: inspeksi-daun-hidroponik)
  const btnScanAi = document.getElementById('btnRunAiScan');
  const btnScanLabel = document.getElementById('btnScanLabel');
  const bbox = document.getElementById('aiBoundingBox');
  const bboxLabel = document.getElementById('aiBoundingLabel');

  if (btnScanAi) {
    btnScanAi.addEventListener('click', async () => {
      if (tabBtnAi) tabBtnAi.click();
      if (btnScanLabel) btnScanLabel.innerText = 'Scanning Roboflow...';
      btnScanAi.disabled = true;

      try {
        const imgEl = document.getElementById('leafImagePreview');
        let base64 = '';
        if (imgEl && imgEl.naturalWidth > 0) {
          const canvas = document.createElement('canvas');
          canvas.width = imgEl.naturalWidth;
          canvas.height = imgEl.naturalHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(imgEl, 0, 0);
          base64 = canvas.toDataURL('image/jpeg', 0.85);
        }

        const res = await fetch('/api/roboflow/inspect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image_base64: base64 })
        });
        const data = await res.json();

        const diagName = document.getElementById('aiDiagnosisName');
        const diagSci = document.getElementById('aiScientificName');
        const diagConf = document.getElementById('aiConfidenceScore');
        const diagSev = document.getElementById('aiSeverityLevel');
        const diagCorr = document.getElementById('aiSensorCorrelationText');

        if (data.has_detections && data.predictions && data.predictions.length > 0) {
          const top = data.predictions[0];
          if (diagName) diagName.innerText = top.class;
          if (diagSci) diagSci.innerText = 'Model: inspeksi-daun-hidroponik';
          if (diagConf) diagConf.innerText = `${top.confidence}%`;
          if (diagSev) diagSev.innerText = top.confidence > 80 ? 'Tingkat: Tinggi' : 'Tingkat: Sedang';
          if (bbox && bboxLabel) {
            bbox.classList.remove('hidden');
            bboxLabel.innerText = `${top.class} (${top.confidence}%)`;
            const w = data.image_dimensions?.width || 640;
            const h = data.image_dimensions?.height || 480;
            bbox.style.left = `${Math.max(0, ((top.x - top.width/2)/w)*100)}%`;
            bbox.style.top = `${Math.max(0, ((top.y - top.height/2)/h)*100)}%`;
            bbox.style.width = `${Math.min(100, (top.width/w)*100)}%`;
            bbox.style.height = `${Math.min(100, (top.height/h)*100)}%`;
          }
          if (diagCorr) {
            diagCorr.innerHTML = `⚠️ <strong>Hasil Roboflow:</strong> Terdeteksi ${data.predictions.length} anomali (${data.predictions.map(p => `${p.class} ${p.confidence}%`).join(', ')}). ${data.summary}`;
          }
        } else {
          if (diagName) diagName.innerText = 'Daun Sehat & Normal';
          if (diagSci) diagSci.innerText = 'Kondisi Tanaman Optimal';
          if (diagConf) diagConf.innerText = '100%';
          if (diagSev) diagSev.innerText = 'Risiko: Nihil';
          if (bbox) bbox.classList.add('hidden');
          if (diagCorr) {
            diagCorr.innerHTML = `✅ <strong>Hasil Roboflow:</strong> Daun hidroponik dalam kondisi bersih dan sehat. Parameter nutrisi air saat ini (pH: ${appState.currentData.ph || 7.0}, Suhu: ${appState.currentData.temp || 25}°C) mendukung pertumbuhan prima.`;
          }
        }
      } catch (err) {
        console.error('Scan AI Roboflow failed:', err);
        const diagCorr = document.getElementById('aiSensorCorrelationText');
        if (diagCorr) diagCorr.innerHTML = `❌ Gagal menghubungi Roboflow: ${err.message}`;
      } finally {
        btnScanAi.disabled = false;
        if (btnScanLabel) btnScanLabel.innerText = 'Scan AI Hama';
      }
    });
  }
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 8.6. TANYA PESTGUARD AI CHAT ASSISTANT & GOOGLE GEMINI INTEGRATION
// ---------------------------------------------------------------------------
function initAiChatAssistant() {
  const chatForm = document.getElementById('aiChatForm');
  const chatInput = document.getElementById('aiChatInput');
  const chatMessages = document.getElementById('aiChatMessages');
  const typingIndicator = document.getElementById('aiTypingIndicator');
  const btnClearChat = document.getElementById('btnClearAiChat');
  const quickButtons = document.querySelectorAll('.ai-quick-btn');

  if (!chatForm || !chatInput || !chatMessages) return;

  function appendMessage(sender, text, isAi = false, source = 'local') {
    const msgDiv = document.createElement('div');
    msgDiv.className = isAi ? 'flex items-start gap-2.5' : 'flex items-start justify-end gap-2.5';

    if (isAi) {
      // Format markdown sederhana (bold, list, bullet, linebreaks)
      let formattedText = text
        .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
        .replace(/\*(.*?)\*/g, '<em>$1</em>')
        .replace(/\n/g, '<br>');

      const isGemini = (source === 'gemini');

      msgDiv.innerHTML = `
        <div class="w-7 h-7 rounded-lg ${isGemini ? 'bg-gradient-to-br from-indigo-600 to-blue-600' : 'bg-emerald-600'} text-white flex items-center justify-center shrink-0 mt-0.5 shadow-xs">
          <i data-lucide="${isGemini ? 'sparkles' : 'bot'}" class="w-4 h-4"></i>
        </div>
        <div class="bg-emerald-50/80 border border-emerald-200/70 text-slate-700 p-3.5 rounded-2xl rounded-tl-none max-w-[90%] leading-relaxed shadow-2xs space-y-1">
          <div class="font-bold text-emerald-900 flex items-center gap-1.5 text-[11px]">
            <span>PestGuard AI</span>
            ${isGemini 
              ? '<span class="text-[9px] bg-gradient-to-r from-indigo-600 to-blue-600 text-white font-semibold px-2 py-0.5 rounded-full flex items-center gap-1"><i data-lucide="sparkles" class="w-2.5 h-2.5"></i> Powered by Google Gemini</span>'
              : '<span class="text-[9px] text-emerald-600 font-normal">Real-Time Sensor Sync</span>'
            }
          </div>
          <div class="text-xs text-slate-700 leading-relaxed">${formattedText}</div>
        </div>
      `;
    } else {
      msgDiv.innerHTML = `
        <div class="bg-emerald-600 text-white p-3 rounded-2xl rounded-tr-none max-w-[85%] leading-relaxed shadow-xs text-xs">
          ${text}
        </div>
        <div class="w-7 h-7 rounded-lg bg-slate-200 text-slate-700 flex items-center justify-center shrink-0 mt-0.5 font-bold text-[10px]">
          Anda
        </div>
      `;
    }

    chatMessages.appendChild(msgDiv);
    chatMessages.scrollTop = chatMessages.scrollHeight;

    if (window.lucide) {
      lucide.createIcons();
    }
  }

  async function handleSend(userText) {
    userText = userText.trim();
    if (!userText) return;

    appendMessage('user', userText, false);
    chatInput.value = '';

    if (typingIndicator) typingIndicator.classList.remove('hidden');

    try {
      const res = await fetch('/api/chat-ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: userText,
          currentData: appState.currentData
        })
      });

      const data = await res.json();
      if (typingIndicator) typingIndicator.classList.add('hidden');

      if (data.success && data.reply) {
        appendMessage('ai', data.reply, true, data.source || 'local');
      } else {
        appendMessage('ai', 'Maaf, sistem AI sedang sibuk. Silakan coba ajukan pertanyaan Anda kembali.', true);
      }
    } catch (e) {
      if (typingIndicator) typingIndicator.classList.add('hidden');
      appendMessage('ai', 'Gagal menghubungi server AI. Pastikan server lokal berjalan lancar.', true);
    }
  }

  chatForm.addEventListener('submit', (e) => {
    e.preventDefault();
    handleSend(chatInput.value);
  });

  quickButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const q = btn.innerText.replace(/^[^\w\s]+/, '').trim();
      handleSend(q);
    });
  });

  if (btnClearChat) {
    btnClearChat.addEventListener('click', () => {
      chatMessages.innerHTML = `
        <div class="flex items-start gap-2.5">
          <div class="w-7 h-7 rounded-lg bg-emerald-600 text-white flex items-center justify-center shrink-0 mt-0.5 shadow-xs">
            <i data-lucide="bot" class="w-4 h-4"></i>
          </div>
          <div class="bg-emerald-50/80 border border-emerald-200/70 text-slate-700 p-3.5 rounded-2xl rounded-tl-none max-w-[90%] leading-relaxed shadow-2xs space-y-1">
            <div class="font-bold text-emerald-900 flex items-center gap-1.5 text-[11px]">
              <span>PestGuard AI Agronomist</span>
              <span class="text-[9px] text-emerald-600 font-normal">Real-Time Sensor Sync</span>
            </div>
            <p>Halo! Riwayat chat telah dibersihkan. Silakan ajukan pertanyaan baru Anda seputar kondisi sawah, hama, atau kualitas air.</p>
          </div>
        </div>
      `;
      if (window.lucide) lucide.createIcons();
    });
  }

  // Setup Modal Gemini API Key
  initGeminiModalControls();
}

// ---------------------------------------------------------------------------
// 8.7. KONTROL MODAL GOOGLE GEMINI API KEY
// ---------------------------------------------------------------------------
function initGeminiModalControls() {
  const modal = document.getElementById('geminiModal');
  const btnOpen = document.getElementById('btnOpenGeminiModal');
  const btnClose = document.getElementById('btnCloseGeminiModal');
  const btnSave = document.getElementById('btnSaveGeminiKey');
  const btnRemove = document.getElementById('btnRemoveGeminiKey');
  const keyInput = document.getElementById('geminiApiKeyInput');
  const notice = document.getElementById('geminiNoticeMsg');
  const statusLabel = document.getElementById('geminiStatusLabel');

  if (!modal || !btnOpen) return;

  const refreshGeminiStatus = async () => {
    try {
      const res = await fetch('/api/gemini-config');
      const data = await res.json();
      if (data.configured) {
        if (statusLabel) statusLabel.innerText = '✨ Gemini AI Aktif';
        btnOpen.className = 'px-2.5 py-1 text-xs rounded-lg border border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100 flex items-center gap-1.5 transition cursor-pointer shadow-2xs font-semibold';
        if (btnRemove) btnRemove.classList.remove('hidden');
        if (keyInput) keyInput.placeholder = `API Key aktif: (${data.masked_key})`;
      } else {
        if (statusLabel) statusLabel.innerText = 'Hubungkan Gemini AI';
        btnOpen.className = 'px-2.5 py-1 text-xs rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 flex items-center gap-1.5 transition cursor-pointer shadow-2xs font-medium';
        if (btnRemove) btnRemove.classList.add('hidden');
        if (keyInput) keyInput.placeholder = 'Paste API Key Anda (AIzaSy...)';
      }
    } catch (e) {}
  };

  btnOpen.addEventListener('click', () => {
    modal.classList.remove('hidden');
    if (notice) notice.classList.add('hidden');
    refreshGeminiStatus();
  });

  if (btnClose) {
    btnClose.addEventListener('click', () => modal.classList.add('hidden'));
  }

  modal.addEventListener('click', (e) => {
    if (e.target === modal) modal.classList.add('hidden');
  });

  if (btnSave) {
    btnSave.addEventListener('click', async () => {
      const keyVal = (keyInput.value || '').trim();
      if (!keyVal) {
        if (notice) {
          notice.className = 'p-2.5 rounded-xl text-xs bg-amber-50 text-amber-800 border border-amber-200 block';
          notice.innerText = 'Masukkan API Key terlebih dahulu sebelum menyimpan.';
        }
        return;
      }

      btnSave.disabled = true;
      btnSave.innerText = 'Menyimpan...';

      try {
        const res = await fetch('/api/gemini-config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_key: keyVal })
        });
        const d = await res.json();

        btnSave.disabled = false;
        btnSave.innerHTML = `<i data-lucide="check" class="w-3.5 h-3.5"></i><span>Simpan & Aktifkan</span>`;

        if (d.success) {
          keyInput.value = '';
          if (notice) {
            notice.className = 'p-2.5 rounded-xl text-xs bg-emerald-50 text-emerald-800 border border-emerald-200 block';
            notice.innerHTML = `✅ <strong>Sukses!</strong> Google Gemini AI kini aktif menjawab pertanyaan Anda.`;
          }
          refreshGeminiStatus();
          setTimeout(() => {
            modal.classList.add('hidden');
          }, 1200);
        }
      } catch (err) {
        btnSave.disabled = false;
        btnSave.innerHTML = `<span>Simpan & Aktifkan</span>`;
        if (notice) {
          notice.className = 'p-2.5 rounded-xl text-xs bg-rose-50 text-rose-800 border border-rose-200 block';
          notice.innerText = 'Gagal menyimpan: ' + err.message;
        }
      }
    });
  }

  if (btnRemove) {
    btnRemove.addEventListener('click', async () => {
      if (!confirm('Hapus Google Gemini API Key dari sistem? (Sistem akan kembali ke mesin lokal)')) return;
      try {
        await fetch('/api/gemini-config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_key: '' })
        });
        keyInput.value = '';
        if (notice) {
          notice.className = 'p-2.5 rounded-xl text-xs bg-blue-50 text-blue-800 border border-blue-200 block';
          notice.innerText = 'API Key berhasil dihapus. Kembali ke mesin agronomi lokal.';
        }
        refreshGeminiStatus();
      } catch (e) {}
    });
  }

  refreshGeminiStatus();
}

// ---------------------------------------------------------------------------
// 8.8. SISTEM NOTIFIKASI WEBSITE & AMBANG BATAS SENSOR (WATER FLOW & AI ADVISOR)
// ---------------------------------------------------------------------------

// 1. Notifikasi Website Melayang (In-App Toast Banner) & Native Desktop Notification
function triggerWebsiteNotification(title, message, type = 'warning') {
  if (appState.thresholds.webAlert === false) return;

  // In-App Toast
  const container = document.getElementById('toastContainer');
  if (container) {
    const toast = document.createElement('div');
    const borderCol = type === 'danger' ? 'border-rose-400 bg-rose-50 text-rose-950' :
                      type === 'success' ? 'border-emerald-400 bg-emerald-50 text-emerald-950' :
                      'border-amber-400 bg-amber-50 text-amber-950';
    const badgeCol = type === 'danger' ? 'bg-rose-600 text-white' :
                     type === 'success' ? 'bg-emerald-600 text-white' :
                     'bg-amber-500 text-white';
    const iconName = type === 'danger' ? 'alert-octagon' :
                     type === 'success' ? 'check-circle-2' : 'alert-triangle';

    const nowStr = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    toast.className = `flex items-start gap-3 p-3.5 rounded-xl border shadow-xl ${borderCol} transition-all duration-300 transform translate-y-3 opacity-0 pointer-events-auto`;
    toast.innerHTML = `
      <div class="w-7 h-7 rounded-lg ${badgeCol} flex items-center justify-center shrink-0 shadow-xs mt-0.5">
        <i data-lucide="${iconName}" class="w-4 h-4"></i>
      </div>
      <div class="flex-1 min-w-0 pr-2">
        <div class="flex items-center justify-between gap-2">
          <h5 class="text-xs font-bold leading-tight">${title}</h5>
          <span class="text-[10px] text-slate-500 font-mono">${nowStr}</span>
        </div>
        <p class="text-[11px] mt-1 text-slate-700 leading-snug">${message}</p>
      </div>
      <button class="text-slate-400 hover:text-slate-700 cursor-pointer p-0.5" onclick="this.parentElement.remove()">
        <i data-lucide="x" class="w-3.5 h-3.5"></i>
      </button>
    `;

    container.appendChild(toast);
    if (window.lucide) {
      lucide.createIcons();
    }

    requestAnimationFrame(() => {
      toast.classList.remove('translate-y-3', 'opacity-0');
      toast.classList.add('translate-y-0', 'opacity-100');
    });

    setTimeout(() => {
      toast.classList.add('opacity-0', 'translate-y-3');
      setTimeout(() => {
        if (toast.parentElement) toast.remove();
      }, 350);
    }, 7000);
  }

  // Native Browser / HP Notification (Mendukung Desktop & Android Chrome via Service Worker)
  if ('Notification' in window && Notification.permission === 'granted') {
    const notifTitle = `[PestGuard] ${title}`;
    const notifOpts = {
      body: message,
      icon: '/favicon.svg',
      badge: '/favicon.svg',
      vibrate: type === 'danger' ? [300, 120, 300, 120, 300] : [180, 80, 180],
      requireInteraction: type === 'danger',
      tag: `pestguard-${type}-${String(title).slice(0, 18)}`
    };
    const showFallback = () => {
      try {
        new Notification(notifTitle, notifOpts);
      } catch (e) {
        console.warn('Native notification error:', e);
      }
    };
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistration('/sw.js')
        .then((reg) => {
          if (reg && typeof reg.showNotification === 'function') {
            return reg.showNotification(notifTitle, notifOpts);
          }
          showFallback();
        })
        .catch(showFallback);
    } else {
      showFallback();
    }
  }
}

// 1b. Minta Izin Notifikasi Otomatis Setiap Masuk Website (Desktop & HP)
function initAutoNotificationPrompt() {
  if (!('Notification' in window)) return;

  // Daftarkan Service Worker agar notifikasi native berjalan mulus di Chrome Android & Desktop
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  if (Notification.permission !== 'default') return;

  const showPermissionBanner = () => {
    if (Notification.permission !== 'default') return;
    if (document.getElementById('pestguardNotifPromptBanner')) return;

    const banner = document.createElement('div');
    banner.id = 'pestguardNotifPromptBanner';
    banner.className = 'fixed top-4 left-1/2 -translate-x-1/2 z-[9999] w-[92vw] max-w-md bg-white border border-emerald-200 shadow-2xl rounded-2xl p-4 flex items-start gap-3 transition-all duration-300';
    banner.innerHTML = `
      <div class="w-10 h-10 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0 shadow-sm text-lg">
        🔔
      </div>
      <div class="flex-1 min-w-0">
        <div class="text-xs font-extrabold text-slate-800">Izinkan Notifikasi PestGuard?</div>
        <p class="text-[11px] text-slate-500 mt-0.5 leading-snug">
          Agar browser/HP langsung memberi peringatan jika <strong>air mati</strong>, <strong>pH/suhu/kelembapan bahaya</strong>, atau <strong>hama terdeteksi</strong>.
        </p>
        <div class="flex items-center gap-2 mt-2.5">
          <button id="btnAllowWebNotifNow" type="button" class="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-bold shadow-xs cursor-pointer transition">
            Izinkan Notifikasi
          </button>
          <button id="btnDismissWebNotif" type="button" class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 text-[11px] font-semibold cursor-pointer transition">
            Nanti
          </button>
        </div>
      </div>
    `;
    document.body.appendChild(banner);

    const btnAllow = document.getElementById('btnAllowWebNotifNow');
    const btnLater = document.getElementById('btnDismissWebNotif');
    if (btnLater) {
      btnLater.addEventListener('click', () => banner.remove());
    }
    if (btnAllow) {
      btnAllow.addEventListener('click', async () => {
        try {
          const perm = await Notification.requestPermission();
          banner.remove();
          if (perm === 'granted') {
            triggerWebsiteNotification(
              'Notifikasi PestGuard Aktif!',
              'Anda akan langsung menerima peringatan jika air mati atau sensor melewati batas aman.',
              'success'
            );
          }
        } catch (e) {
          banner.remove();
        }
      });
    }
  };

  // Coba minta izin langsung saat masuk web; jika browser menahan (butuh klik user), langsung tampilkan banner 1-klik
  setTimeout(() => {
    if (Notification.permission !== 'default') return;
    try {
      const p = Notification.requestPermission();
      if (p && typeof p.then === 'function') {
        let settled = false;
        p.then((perm) => {
          settled = true;
          if (perm === 'granted') {
            triggerWebsiteNotification(
              'Notifikasi PestGuard Aktif!',
              'Peringatan otomatis aktif untuk air mati, sensor bahaya, dan deteksi hama.',
              'success'
            );
          } else if (perm === 'default') {
            showPermissionBanner();
          }
        }).catch(() => {
          settled = true;
          showPermissionBanner();
        });
        setTimeout(() => {
          if (!settled && Notification.permission === 'default') showPermissionBanner();
        }, 700);
      } else {
        showPermissionBanner();
      }
    } catch (e) {
      showPermissionBanner();
    }
  }, 900);
}
document.addEventListener('DOMContentLoaded', initAutoNotificationPrompt);

// 2. Audio Beep Alarm (Web Audio API)
function playWarningBeep() {
  if (!appState.thresholds.soundAlert) return;
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = 'triangle';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(440, ctx.currentTime + 0.35);

    gain.gain.setValueAtTime(0.2, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.35);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start();
    osc.stop(ctx.currentTime + 0.35);
  } catch (e) {}
}

// 3. Tambahkan Catatan Riwayat Peringatan ke DOM
function addAlertHistoryItem(title, desc, type = 'warning') {
  const historyList = document.getElementById('alertHistoryList');
  if (!historyList) return;

  const item = document.createElement('div');
  const borderCol = type === 'danger' ? 'bg-rose-50/80 border-rose-200' :
                    type === 'success' ? 'bg-emerald-50/80 border-emerald-200' :
                    'bg-amber-50/80 border-amber-200';
  const badgeCol = type === 'danger' ? 'bg-rose-100 text-rose-800' :
                   type === 'success' ? 'badge-pill-aman' :
                   'bg-amber-100 text-amber-800';
  const badgeText = type === 'danger' ? 'Kritis' : (type === 'success' ? 'Aman' : 'Peringatan');

  const nowStr = new Date().toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

  item.className = `p-3 rounded-xl border flex items-center justify-between transition-all ${borderCol}`;
  item.innerHTML = `
    <div class="pr-2">
      <div class="flex items-center gap-2">
        <span class="font-bold text-slate-800 block">${title}</span>
        <span class="text-[10px] text-slate-400 font-mono">${nowStr}</span>
      </div>
      <span class="text-slate-600 text-[11px] block mt-0.5">${desc}</span>
    </div>
    <span class="${badgeCol} px-2.5 py-0.5 rounded-full text-[10px] font-bold shrink-0">${badgeText}</span>
  `;

  // Bersihkan placeholder jika masih default
  if (historyList.children.length === 1 && historyList.children[0].innerText.includes('Sistem Monitoring Aktif')) {
    historyList.innerHTML = '';
  }

  historyList.prepend(item);

  // Batasi maksimal 20 item riwayat
  while (historyList.children.length > 20) {
    historyList.removeChild(historyList.lastChild);
  }
}

// Throttle timestamps agar tidak spam setiap polling detik
const _alertThrottle = {
  waterOffSince: 0,
  waterOffAlerted: 0,
  wasWaterOff: false,
  phAlerted: 0,
  tempAlerted: 0,
  humAlerted: 0
};
const ALERT_COOLDOWN_MS = 10 * 60 * 1000; // 10 menit jeda ulangi jika air masih mati
const SENSOR_ALERT_COOLDOWN_MS = 5 * 60 * 1000; // 5 menit jeda ulangi peringatan pH/Suhu/Kelembapan

// 4. Periksa Peringatan Realtime (Air Mati + pH / Suhu / Kelembapan di luar ambang batas)
function checkThresholdsAndAlert(data) {
  if (!data) return;
  const now = Date.now();
  const th = appState.thresholds || {};

  // A. Cek Aliran Air Mati
  if (data.flow_rate !== null && data.flow_rate !== undefined) {
    const flow = Number(data.flow_rate);
    if (!isNaN(flow)) {
      const badge = document.getElementById('waterAlertLiveBadge');
      if (badge) {
        if (flow <= 0.05) {
          badge.innerText = `AIR MATI (${flow.toFixed(2)} L/m)`;
          badge.className = 'text-[11px] font-bold px-3 py-1 rounded-full bg-rose-100 text-rose-700 border border-rose-300';
        } else {
          badge.innerText = `Air Mengalir Normal (${flow.toFixed(2)} L/m)`;
          badge.className = 'text-[11px] font-bold px-3 py-1 rounded-full bg-emerald-100 text-emerald-700 border border-emerald-300';
        }
      }

      if (flow <= 0.05) {
        if (!_alertThrottle.waterOffSince) _alertThrottle.waterOffSince = now;
        if (now - _alertThrottle.waterOffSince >= 15000) {
          if (!_alertThrottle.wasWaterOff || (now - _alertThrottle.waterOffAlerted >= ALERT_COOLDOWN_MS)) {
            _alertThrottle.wasWaterOff = true;
            _alertThrottle.waterOffAlerted = now;
            const title = 'AIR HIDROPONIK MATI!';
            const msg = `Debit air terbaca ${flow.toFixed(2)} L/m. Segera cek pompa atau saluran air hidroponik!`;
            triggerWebsiteNotification(title, msg, 'danger');
            playWarningBeep();
            addAlertHistoryItem(title, msg, 'danger');
          }
        }
      } else {
        const wasOff = _alertThrottle.wasWaterOff;
        _alertThrottle.waterOffSince = 0;
        _alertThrottle.wasWaterOff = false;
        if (wasOff) {
          const title = 'Air Hidroponik Menyala Kembali';
          const msg = `Aliran air kembali normal: ${flow.toFixed(2)} L/m.`;
          triggerWebsiteNotification(title, msg, 'success');
          addAlertHistoryItem(title, msg, 'success');
        }
      }
    }
  }

  // B. Cek pH Air di luar batas aman
  if (data.ph !== null && data.ph !== undefined && !isNaN(Number(data.ph))) {
    const ph = Number(data.ph);
    const phMin = Number(th.phMin ?? 5.5);
    const phMax = Number(th.phMax ?? 6.5);
    if ((ph < phMin || ph > phMax) && (now - _alertThrottle.phAlerted >= SENSOR_ALERT_COOLDOWN_MS)) {
      _alertThrottle.phAlerted = now;
      const title = 'pH Air di Luar Batas Aman!';
      const msg = `pH saat ini ${ph.toFixed(2)} (batas aman: ${phMin}–${phMax}). Segera cek larutan nutrisi!`;
      triggerWebsiteNotification(title, msg, 'danger');
      playWarningBeep();
      addAlertHistoryItem(title, msg, 'danger');
    }
  }

  // C. Cek Suhu Udara di luar batas aman
  if (data.temp !== null && data.temp !== undefined && !isNaN(Number(data.temp))) {
    const temp = Number(data.temp);
    const tMin = Number(th.tempMin ?? 20);
    const tMax = Number(th.tempMax ?? 28);
    if ((temp < tMin || temp > tMax) && (now - _alertThrottle.tempAlerted >= SENSOR_ALERT_COOLDOWN_MS)) {
      _alertThrottle.tempAlerted = now;
      const title = 'Suhu Greenhouse di Luar Batas!';
      const msg = `Suhu saat ini ${temp.toFixed(1)}°C (batas aman: ${tMin}–${tMax}°C).`;
      triggerWebsiteNotification(title, msg, 'warning');
      playWarningBeep();
      addAlertHistoryItem(title, msg, 'warning');
    }
  }

  // D. Cek Kelembapan Udara di luar batas aman
  if (data.humidity !== null && data.humidity !== undefined && !isNaN(Number(data.humidity))) {
    const hum = Number(data.humidity);
    const hMin = Number(th.humMin ?? 55);
    const hMax = Number(th.humMax ?? 75);
    if ((hum < hMin || hum > hMax) && (now - _alertThrottle.humAlerted >= SENSOR_ALERT_COOLDOWN_MS)) {
      _alertThrottle.humAlerted = now;
      const title = 'Kelembapan di Luar Batas!';
      const msg = `Kelembapan saat ini ${hum.toFixed(1)}% (batas aman: ${hMin}–${hMax}%).`;
      triggerWebsiteNotification(title, msg, 'warning');
      playWarningBeep();
      addAlertHistoryItem(title, msg, 'warning');
    }
  }
}

// 4b. Inisialisasi Pengaturan Notifikasi Push HP (Khusus Air Mati via ntfy.sh)
function initWaterAlertPushUI() {
  const topicInput = document.getElementById('waterAlertTopicInput');
  const delayInput = document.getElementById('waterAlertDelayInput');
  const cooldownInput = document.getElementById('waterAlertCooldownInput');
  const chkEnabled = document.getElementById('chkWaterAlertEnabled');
  const chkRecover = document.getElementById('chkWaterAlertRecover');
  const btnGen = document.getElementById('btnGenWaterTopic');
  const btnSave = document.getElementById('btnSaveWaterAlert');
  const btnTest = document.getElementById('btnTestWaterAlert');
  const statusEl = document.getElementById('waterAlertStatusMsg');
  if (!topicInput) return;

  const setMsg = (txt, isErr = false) => {
    if (!statusEl) return;
    statusEl.innerText = txt;
    statusEl.className = isErr
      ? 'text-[11px] font-semibold text-rose-600'
      : 'text-[11px] font-semibold text-emerald-700';
  };

  const applyWaterCfgToDom = (cfg) => {
    if (!cfg || typeof cfg !== 'object') return;
    if (cfg.ntfyTopic !== undefined && document.activeElement !== topicInput) topicInput.value = cfg.ntfyTopic || '';
    if (delayInput && cfg.delaySeconds !== undefined && document.activeElement !== delayInput) {
      const d = parseInt(cfg.delaySeconds, 10);
      if (!Number.isNaN(d)) delayInput.value = String(d);
    }
    if (cooldownInput && cfg.cooldownMinutes !== undefined && document.activeElement !== cooldownInput) {
      const c = parseInt(cfg.cooldownMinutes, 10);
      if (!Number.isNaN(c)) cooldownInput.value = String(c);
    }
    if (chkEnabled && cfg.enabled !== undefined) chkEnabled.checked = cfg.enabled !== false;
    if (chkRecover && cfg.notifyOnRecover !== undefined) chkRecover.checked = cfg.notifyOnRecover !== false;
  };

  try {
    const cachedWa = JSON.parse(localStorage.getItem('pestguard_water_alert_v1') || 'null');
    if (cachedWa) applyWaterCfgToDom(cachedWa);
  } catch (e) {}

  const persistWaterAlertNow = async (showStatus = false) => {
    const parsedDelay = delayInput ? parseInt(delayInput.value, 10) : 15;
    const parsedCool = cooldownInput ? parseInt(cooldownInput.value, 10) : 10;
    const payload = {
      enabled: chkEnabled ? chkEnabled.checked : true,
      ntfyTopic: topicInput.value.trim(),
      delaySeconds: Number.isNaN(parsedDelay) ? 15 : Math.max(3, parsedDelay),
      cooldownMinutes: Number.isNaN(parsedCool) ? 10 : Math.max(1, parsedCool),
      notifyOnRecover: chkRecover ? chkRecover.checked : true
    };
    try { localStorage.setItem('pestguard_water_alert_v1', JSON.stringify(payload)); } catch (e) {}
    if (typeof window.saveAllUiPrefsNow === 'function') window.saveAllUiPrefsNow();
    try {
      const r = await fetch('/api/water-alert/config', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const d = await r.json();
      if (d && d.success) {
        if (d.config) {
          try { localStorage.setItem('pestguard_water_alert_v1', JSON.stringify(d.config)); } catch (e) {}
        }
        if (showStatus) setMsg('Pengaturan Notifikasi HP tersimpan!');
      } else if (showStatus) {
        setMsg((d && d.error) || 'Gagal menyimpan', true);
      }
    } catch (e) {
      if (showStatus) setMsg('Gagal menghubungi server', true);
    }
  };

  let waTimer = null;
  const persistWaterAlertDebounced = () => {
    if (waTimer) clearTimeout(waTimer);
    waTimer = setTimeout(() => persistWaterAlertNow(false), 300);
  };

  fetch('/api/water-alert/config?t=' + Date.now(), { cache: 'no-store' })
    .then(r => r.json())
    .then(d => {
      if (!d || !d.success || !d.config) return;
      applyWaterCfgToDom(d.config);
      try { localStorage.setItem('pestguard_water_alert_v1', JSON.stringify(d.config)); } catch (e) {}
      if (d.state && d.state.lastPushStatus) setMsg(d.state.lastPushStatus, d.state.lastPushStatus.includes('Gagal') || d.state.lastPushStatus.includes('Error'));
    })
    .catch(() => {});

  [topicInput, delayInput, cooldownInput].forEach((el) => {
    if (!el) return;
    el.addEventListener('change', () => persistWaterAlertNow(false));
    el.addEventListener('input', persistWaterAlertDebounced);
  });
  [chkEnabled, chkRecover].forEach((el) => {
    if (el) el.addEventListener('change', () => persistWaterAlertNow(false));
  });

  if (btnGen) {
    btnGen.addEventListener('click', () => {
      const rand = Math.random().toString(36).slice(2, 8);
      topicInput.value = `pestguard-air-${rand}`;
      persistWaterAlertNow(false);
      setMsg('Topik baru dibuat & tersimpan — masukkan topik ini ke app ntfy di HP.');
    });
  }

  if (btnSave) {
    btnSave.addEventListener('click', () => persistWaterAlertNow(true));
  }

  if (btnTest) {
    btnTest.addEventListener('click', async () => {
      const topic = topicInput.value.trim();
      if (!topic) {
        setMsg('Isi Nama Topik ntfy dulu (atau klik Acak).', true);
        return;
      }
      setMsg('Mengirim tes notifikasi ke HP...');
      try {
        const r = await fetch('/api/water-alert/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ntfyTopic: topic })
        });
        const d = await r.json();
        if (d.success) {
          setMsg(`Tes notif terkirim ke topik "${d.topic}"! Cek HP Anda.`);
        } else {
          setMsg(`Gagal kirim: ${d.error || 'Cek koneksi internet'}`, true);
        }
      } catch (e) {
        setMsg('Gagal menghubungi server', true);
      }
    });
  }
}
document.addEventListener('DOMContentLoaded', initWaterAlertPushUI);

// 5. Inisialisasi Kontrol Pengaturan Ambang Batas & AI Advisor (pH, Kelembapan, dan Suhu)
function initThresholdControls() {
  const elPhMin = document.getElementById('settingPhMin');
  const elPhMax = document.getElementById('settingPhMax');
  const elHumMin = document.getElementById('settingHumMin');
  const elHumMax = document.getElementById('settingHumMax');
  const elTempMin = document.getElementById('settingTempMin');
  const elTempMax = document.getElementById('settingTempMax');
  const elWebNotif = document.getElementById('settingWebNotification');
  const elSoundAlert = document.getElementById('settingSoundAlert');
  const btnSave = document.getElementById('btnSaveThresholdSettings');
  const notice = document.getElementById('thresholdSaveNotice');

  const btnToggleAdvisor = document.getElementById('btnToggleAiThresholdAdvisor');
  const advisorBox = document.getElementById('aiThresholdAdvisorBox');
  const btnClearHistory = document.getElementById('btnClearAlertHistory');
  const historyList = document.getElementById('alertHistoryList');

  // Muat nilai tersimpan ke input form
  if (elPhMin) elPhMin.value = appState.thresholds.phMin || 5.5;
  if (elPhMax) elPhMax.value = appState.thresholds.phMax || 6.5;
  if (elHumMin) elHumMin.value = appState.thresholds.humMin || 55;
  if (elHumMax) elHumMax.value = appState.thresholds.humMax || 75;
  if (elTempMin) elTempMin.value = appState.thresholds.tempMin || 20.0;
  if (elTempMax) elTempMax.value = appState.thresholds.tempMax || 28.0;
  if (elWebNotif) elWebNotif.checked = appState.thresholds.webAlert !== false;
  if (elSoundAlert) elSoundAlert.checked = appState.thresholds.soundAlert !== false;

  // Simpan Pengaturan
  if (btnSave) {
    btnSave.addEventListener('click', async () => {
      const phMinVal = parseFloat(elPhMin ? elPhMin.value : 5.5) || 5.5;
      const phMaxVal = parseFloat(elPhMax ? elPhMax.value : 6.5) || 6.5;
      const humMinVal = parseFloat(elHumMin ? elHumMin.value : 55) || 55;
      const humMaxVal = parseFloat(elHumMax ? elHumMax.value : 75) || 75;
      const tempMinVal = parseFloat(elTempMin ? elTempMin.value : 20.0) || 20.0;
      const tempMaxVal = parseFloat(elTempMax ? elTempMax.value : 28.0) || 28.0;
      const webAlertVal = elWebNotif ? elWebNotif.checked : true;
      const soundAlertVal = elSoundAlert ? elSoundAlert.checked : true;

      appState.thresholds = {
        phMin: phMinVal,
        phMax: phMaxVal,
        humMin: humMinVal,
        humMax: humMaxVal,
        tempMin: tempMinVal,
        tempMax: tempMaxVal,
        webAlert: webAlertVal,
        soundAlert: soundAlertVal
      };

      localStorage.setItem('pestguard_thresholds', JSON.stringify(appState.thresholds));

      // Minta izin Browser Desktop Notification jika diaktifkan
      if (webAlertVal && 'Notification' in window && Notification.permission === 'default') {
        try {
          await Notification.requestPermission();
        } catch (e) {}
      }

      if (notice) {
        notice.className = 'p-2.5 rounded-xl text-center text-xs bg-emerald-50 text-emerald-800 border border-emerald-200 block';
        notice.innerHTML = `✓ Pengaturan batas aman (pH: ${phMinVal}-${phMaxVal}, Kelembapan: ${humMinVal}-${humMaxVal}%, Suhu: ${tempMinVal}-${tempMaxVal}°C) berhasil disimpan!`;
        setTimeout(() => {
          notice.className = 'hidden';
        }, 4000);
      }

      // Notifikasi Toast Website Konfirmasi
      triggerWebsiteNotification(
        'Pengaturan Ambang Batas Disimpan',
        `Batas aman aktif: pH ${phMinVal}-${phMaxVal}, Kelembapan ${humMinVal}-${humMaxVal}%, Suhu ${tempMinVal}-${tempMaxVal}°C.`,
        'success'
      );
    });
  }

  // Toggle AI Advisor Box
  if (btnToggleAdvisor && advisorBox) {
    btnToggleAdvisor.addEventListener('click', () => {
      advisorBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      advisorBox.classList.add('ring-2', 'ring-emerald-400');
      setTimeout(() => advisorBox.classList.remove('ring-2', 'ring-emerald-400'), 1500);
    });
  }

  // =========================================================================
  // SISTEM REKOMENDASI HIDROPONIK CEPAT (FOKUS: PH, KELEMBAPAN & SUHU)
  // =========================================================================
  const PLANT_PRESETS = {
    pakcoy: {
      name: 'Hidroponik Pakcoy',
      icon: '🥬',
      title: '🥬 Rekomendasi Hidroponik Pakcoy (Bok Choy)',
      phMin: 5.5,
      phMax: 6.5,
      humMin: 60,
      humMax: 75,
      tempMin: 20.0,
      tempMax: 28.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Hidroponik Pakcoy bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.5 - 6.5</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">60% - 75%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">20 - 28°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 1050 – 1400 ppm (EC 1.5 – 2.0).<br>
            • <strong>Tips:</strong> Jaga suhu tandon &lt; 28°C cegah busuk akar (*Pythium*). Pakcoy sangat renyah pada iklim sejuk. Panen 30–35 HSS.
          </p>
        </div>
      `
    },
    bayam: {
      name: 'Hidroponik Bayam',
      icon: '🥬',
      title: '🥬 Rekomendasi Hidroponik Bayam (Hijau/Merah)',
      phMin: 6.0,
      phMax: 6.8,
      humMin: 60,
      humMax: 75,
      tempMin: 22.0,
      tempMax: 28.5,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Hidroponik Bayam bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">6.0 - 6.8</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">60% - 75%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">22 - 28°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 900 – 1200 ppm (EC 1.2 – 1.6).<br>
            • <strong>Tips:</strong> Bayam sensitif jika pH &lt; 5.8 (daun mudah menguning/klorosis). Suhu stabil 22–28°C mempercepat panen kilat 25–30 HSS.
          </p>
        </div>
      `
    },
    selada: {
      name: 'Hidroponik Selada',
      icon: '🥬',
      title: '🥬 Rekomendasi Hidroponik Selada (Lettuce / Romaine)',
      phMin: 5.5,
      phMax: 6.5,
      humMin: 65,
      humMax: 80,
      tempMin: 18.0,
      tempMax: 26.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Hidroponik Selada bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.5 - 6.5</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">65% - 80%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">18 - 26°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 560 – 840 ppm (EC 0.8 – 1.2, jangan terlalu pekat!).<br>
            • <strong>Tips:</strong> Selada butuh suhu tandon dingin (&lt; 26°C). Suhu &gt; 28°C menyebabkan *tipburn* (ujung daun gosong) dan cepat berbunga pahit.
          </p>
        </div>
      `
    },
    caisim: {
      name: 'Hidroponik Caisim / Sawi',
      icon: '🥬',
      title: '🥬 Rekomendasi Hidroponik Caisim / Sawi Manis',
      phMin: 5.5,
      phMax: 6.5,
      humMin: 60,
      humMax: 75,
      tempMin: 20.0,
      tempMax: 29.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Hidroponik Caisim bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.5 - 6.5</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">60% - 75%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">20 - 29°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 1000 – 1200 ppm (EC 1.5 – 1.8).<br>
            • <strong>Tips:</strong> Tahan banting, toleran terhadap cuaca tropis, panen cepat 25–30 HSS.
          </p>
        </div>
      `
    },
    kangkung: {
      name: 'Hidroponik Kangkung',
      icon: '🥬',
      title: '🥬 Rekomendasi Hidroponik Kangkung',
      phMin: 5.8,
      phMax: 6.8,
      humMin: 65,
      humMax: 85,
      tempMin: 22.0,
      tempMax: 32.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Hidroponik Kangkung bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.8 - 6.8</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">65% - 85%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">22 - 32°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 1050 – 1400 ppm (EC 1.5 – 2.0).<br>
            • <strong>Tips:</strong> Paling tahan suhu panas dan paling toleran terhadap kondisi air. Panen kilat 20–25 HSS.
          </p>
        </div>
      `
    },
    seledri: {
      name: 'Hidroponik Seledri',
      icon: '🌿',
      title: '🌿 Rekomendasi Hidroponik Seledri (Celery)',
      phMin: 5.8,
      phMax: 6.8,
      humMin: 60,
      humMax: 75,
      tempMin: 18.0,
      tempMax: 26.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Hidroponik Seledri bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.8 - 6.8</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">60% - 75%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">18 - 26°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 1200 – 1600 ppm (EC 1.8 – 2.4).<br>
            • <strong>Tips:</strong> Sangat menyukai hawa dingin/sejuk. Tangkai daun renyah dan wangi jika suhu tandon &lt; 25°C.
          </p>
        </div>
      `
    },
    kale: {
      name: 'Hidroponik Kale',
      icon: '🥬',
      title: '🥬 Rekomendasi Hidroponik Kale (Curly / Nero)',
      phMin: 5.5,
      phMax: 6.5,
      humMin: 55,
      humMax: 70,
      tempMin: 18.0,
      tempMax: 26.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Hidroponik Kale bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.5 - 6.5</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">55% - 70%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">18 - 26°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 1200 – 1800 ppm (EC 1.8 – 2.5).<br>
            • <strong>Tips:</strong> Superfood bernilai tinggi, butuh sinar matahari melimpah dan suhu sejuk agar daun keriting tebal.
          </p>
        </div>
      `
    },
    tomat: {
      name: 'Tomat Cherry Hidroponik',
      icon: '🍅',
      title: '🍅 Rekomendasi Tomat Cherry Hidroponik',
      phMin: 5.8,
      phMax: 6.5,
      humMin: 60,
      humMax: 75,
      tempMin: 20.0,
      tempMax: 28.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Tomat Cherry Hidroponik bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.8 - 6.5</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">60% - 75%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">20 - 28°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 1400 – 2000 ppm (EC 2.0 – 2.8 saat berbuah).<br>
            • <strong>Tips:</strong> Hindari suhu &gt; 32°C saat berbunga agar serbuk sari tidak steril dan bunga tidak rontok.
          </p>
        </div>
      `
    },
    stroberi: {
      name: 'Hidroponik Stroberi',
      icon: '🍓',
      title: '🍓 Rekomendasi Hidroponik Stroberi',
      phMin: 5.5,
      phMax: 6.5,
      humMin: 65,
      humMax: 75,
      tempMin: 16.0,
      tempMax: 24.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Hidroponik Stroberi bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.5 - 6.5</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">65% - 75%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">16 - 24°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 700 – 900 ppm (EC 1.0 – 1.4).<br>
            • <strong>Tips:</strong> Suhu dingin malam hari 16–20°C menghasilkan buah stroberi yang manis dan beraroma wangi kuat.
          </p>
        </div>
      `
    },
    melon: {
      name: 'Melon Hidroponik',
      icon: '🍈',
      title: '🍈 Rekomendasi Melon Hidroponik (Dutch Bucket)',
      phMin: 5.8,
      phMax: 6.5,
      humMin: 55,
      humMax: 70,
      tempMin: 22.0,
      tempMax: 30.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Melon Hidroponik bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.8 - 6.5</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">55% - 70%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">22 - 30°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 1500 – 2200 ppm (EC 2.0 – 2.8 saat pembentukan jaring *netting*).<br>
            • <strong>Tips:</strong> Butuh panas matahari penuh untuk fotosintesis gula buah. Suhu 24–30°C sangat optimal.
          </p>
        </div>
      `
    },
    cabai: {
      name: 'Cabai / Rawit Hidroponik',
      icon: '🌶️',
      title: '🌶️ Rekomendasi Cabai / Rawit Hidroponik (Dutch Bucket)',
      phMin: 5.8,
      phMax: 6.5,
      humMin: 60,
      humMax: 75,
      tempMin: 22.0,
      tempMax: 30.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Cabai Hidroponik bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.8 - 6.5</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">60% - 75%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">22 - 30°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 1260 – 1750 ppm (EC 1.8 – 2.5 mS/cm).<br>
            • <strong>Tips:</strong> Jaga kelembapan jangan > 80% saat berbunga agar putik tidak rontok. Cukupi unsur Kalsium cegah busuk pantat buah (*ber*).
          </p>
        </div>
      `
    },
    timun: {
      name: 'Timun Jepang Hidroponik',
      icon: '🥒',
      title: '🥒 Rekomendasi Timun Jepang Hidroponik',
      phMin: 5.5,
      phMax: 6.0,
      humMin: 65,
      humMax: 75,
      tempMin: 22.0,
      tempMax: 28.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Timun Hidroponik bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.5 - 6.0</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">65% - 75%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">22 - 28°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 1190 – 1750 ppm (EC 1.7 – 2.5 mS/cm).<br>
            • <strong>Tips:</strong> Pertumbuhan sangat cepat, panen tiap 2 hari sekali setelah umur 35 HSS. Suka pH sedikit lebih asam (5.5–6.0).
          </p>
        </div>
      `
    },
    mint: {
      name: 'Daun Mint Hidroponik',
      icon: '🍃',
      title: '🍃 Rekomendasi Daun Mint Hidroponik',
      phMin: 5.5,
      phMax: 6.5,
      humMin: 60,
      humMax: 70,
      tempMin: 18.0,
      tempMax: 24.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Daun Mint bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.5 - 6.5</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">60% - 70%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">18 - 24°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 1400 – 1680 ppm (EC 2.0 – 2.4 mS/cm).<br>
            • <strong>Tips:</strong> Sangat menyukai udara sejuk. Rajin pangkas pucuk (*pruning*) agar bercabang rimbun dan aroma menthol tajam.
          </p>
        </div>
      `
    },
    daunbawang: {
      name: 'Daun Bawang / Prei',
      icon: '🌱',
      title: '🌱 Rekomendasi Daun Bawang / Prei Hidroponik',
      phMin: 6.0,
      phMax: 7.0,
      humMin: 60,
      humMax: 75,
      tempMin: 18.0,
      tempMax: 26.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Daun Bawang bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">6.0 - 7.0</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">60% - 75%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">18 - 26°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 980 – 1260 ppm (EC 1.4 – 1.8 mS/cm).<br>
            • <strong>Tips:</strong> Toleran rentang pH netral hingga 7.0. Batang renyah jika tandon mendapat aerasi oksigen cukup.
          </p>
        </div>
      `
    },
    kemangi: {
      name: 'Kemangi / Basil Hidroponik',
      icon: '🌿',
      title: '🌿 Rekomendasi Kemangi / Sweet Basil Hidroponik',
      phMin: 5.5,
      phMax: 6.5,
      humMin: 55,
      humMax: 70,
      tempMin: 20.0,
      tempMax: 28.0,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">Oh, untuk Kemangi / Basil bagusnya:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">5.5 - 6.5</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">55% - 70%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">20 - 28°C</strong>
            </div>
          </div>
          <p class="text-[11px] text-slate-600 leading-snug">
            • <strong>Target Nutrisi (AB Mix):</strong> 700 – 1120 ppm (EC 1.0 – 1.6 mS/cm).<br>
            • <strong>Tips:</strong> Jangan biarkan berbunga agar daun tidak pahit. Pangkas pucuk bunga segera saat mulai muncul.
          </p>
        </div>
      `
    }
  };

  let currentSelectedPlantKey = 'pakcoy';

  const refreshPlantPresetsWithCustom = () => {
    try {
      const saved = localStorage.getItem('pestguard_custom_plants');
      const customMap = saved ? JSON.parse(saved) : {};
      Object.keys(PLANT_PRESETS).forEach(k => {
        if (PLANT_PRESETS[k].isCustom) delete PLANT_PRESETS[k];
      });
      Object.keys(customMap).forEach(k => {
        PLANT_PRESETS[k] = customMap[k];
      });
    } catch (e) {
      console.warn('Gagal memuat tanaman kustom:', e);
    }
  };

  const renderPlantPresetChips = () => {
    const container = document.getElementById('plantPresetChipsContainer');
    if (!container) return;

    container.innerHTML = '';
    refreshPlantPresetsWithCustom();

    const keys = Object.keys(PLANT_PRESETS);
    keys.forEach(key => {
      const p = PLANT_PRESETS[key];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('data-plant', key);
      btn.className = (key === currentSelectedPlantKey)
        ? 'plant-chip-btn px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white border border-emerald-600 text-[11px] font-bold transition cursor-pointer shadow-xs flex items-center gap-1 active:scale-95'
        : 'plant-chip-btn px-2.5 py-1.5 rounded-lg bg-white hover:bg-emerald-50 border border-emerald-200 text-slate-700 hover:text-emerald-800 text-[11px] font-medium transition cursor-pointer shadow-2xs flex items-center gap-1 active:scale-95';

      const shortName = p.name.replace(/^Hidroponik\s+/i, '');
      btn.innerHTML = `${p.icon || '🌱'} ${shortName}${p.isCustom ? ' <span class="text-[9px] bg-emerald-100 text-emerald-900 px-1 py-0.2 rounded font-bold">Kustom</span>' : ''}`;

      btn.addEventListener('click', () => {
        selectPlantPreset(key, true);
      });

      container.appendChild(btn);
    });

    // Tambah tombol "+ Tambah Baru" di akhir barisan chip
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'px-2.5 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-dashed border-emerald-400 text-emerald-800 text-[11px] font-bold transition cursor-pointer shadow-2xs flex items-center gap-1 active:scale-95';
    addBtn.innerHTML = `
      <i data-lucide="plus-circle" class="w-3.5 h-3.5 text-emerald-600"></i>
      <span>+ Tambah Baru</span>
    `;
    addBtn.addEventListener('click', () => {
      openAddCustomPlantModal();
    });
    container.appendChild(addBtn);

    if (window.lucide) lucide.createIcons();
  };

  const selectPlantPreset = (plantKey, autoApply = false, skipCloudSave = false) => {
    refreshPlantPresetsWithCustom();
    const preset = PLANT_PRESETS[plantKey];
    if (!preset) return;
    currentSelectedPlantKey = plantKey;
    try { localStorage.setItem('pestguard_selected_plant', plantKey); } catch (e) {}

    // Update styling tombol chip
    document.querySelectorAll('.plant-chip-btn').forEach(btn => {
      const p = btn.getAttribute('data-plant');
      if (p === plantKey) {
        btn.className = 'plant-chip-btn px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white border border-emerald-600 text-[11px] font-bold transition cursor-pointer shadow-xs flex items-center gap-1 active:scale-95';
      } else {
        btn.className = 'plant-chip-btn px-2.5 py-1.5 rounded-lg bg-white hover:bg-emerald-50 border border-emerald-200 text-slate-700 hover:text-emerald-800 text-[11px] font-medium transition cursor-pointer shadow-2xs flex items-center gap-1 active:scale-95';
      }
    });

    // Render detail
    const titleEl = document.getElementById('selectedPlantTitle');
    const detailsEl = document.getElementById('selectedPlantDetailsContent');
    if (titleEl) {
      titleEl.innerHTML = `
        <span class="flex items-center gap-1.5">${preset.title || preset.name}</span>
        ${preset.isCustom ? `<button type="button" onclick="deleteCustomPlant('${plantKey}')" class="ml-auto px-2 py-0.5 text-[10px] text-rose-600 hover:text-rose-800 hover:bg-rose-50 rounded border border-rose-200 font-semibold cursor-pointer flex items-center gap-1" title="Hapus Tanaman Kustom Ini"><i data-lucide="trash-2" class="w-2.5 h-2.5"></i> Hapus</button>` : ''}
      `;
    }
    if (detailsEl) detailsEl.innerHTML = preset.desc;

    // Jika autoApply aktif, langsung isi dan simpan
    if (autoApply) {
      applyPresetValues(preset);
    } else if (!skipCloudSave && typeof window.saveAllUiPrefsNow === 'function') {
      window.saveAllUiPrefsNow();
    }

    if (window.lucide) lucide.createIcons();
  };

  const applyPresetValues = (preset) => {
    if (!preset) return;
    if (elPhMin) elPhMin.value = preset.phMin;
    if (elPhMax) elPhMax.value = preset.phMax;
    if (elHumMin) elHumMin.value = preset.humMin;
    if (elHumMax) elHumMax.value = preset.humMax;
    if (elTempMin) elTempMin.value = preset.tempMin;
    if (elTempMax) elTempMax.value = preset.tempMax;

    appState.thresholds.phMin = preset.phMin;
    appState.thresholds.phMax = preset.phMax;
    appState.thresholds.humMin = preset.humMin;
    appState.thresholds.humMax = preset.humMax;
    appState.thresholds.tempMin = preset.tempMin;
    appState.thresholds.tempMax = preset.tempMax;

    localStorage.setItem('pestguard_thresholds', JSON.stringify(appState.thresholds));
    if (typeof window.saveAllUiPrefsNow === 'function') window.saveAllUiPrefsNow();

    triggerWebsiteNotification(
      `Batas Aman ${preset.name} Aktif!`,
      `Parameter disesuaikan: pH ${preset.phMin}-${preset.phMax}, Kelembapan ${preset.humMin}-${preset.humMax}%, Suhu ${preset.tempMin}-${preset.tempMax}°C.`,
      'success'
    );

    if (notice) {
      notice.className = 'p-2.5 rounded-xl text-center text-xs bg-emerald-50 text-emerald-800 border border-emerald-200 block';
      notice.innerHTML = `✓ Rekomendasi batas ${preset.name} (pH, Kelembapan & Suhu) berhasil diterapkan ke sistem!`;
      setTimeout(() => { notice.className = 'hidden'; }, 3500);
    }
  };

  window.openAddCustomPlantModal = () => {
    const modal = document.getElementById('modalAddCustomPlant');
    const form = document.getElementById('formAddCustomPlant');
    if (form) form.reset();
    if (modal) modal.classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
  };

  window.closeAddCustomPlantModal = () => {
    const modal = document.getElementById('modalAddCustomPlant');
    if (modal) modal.classList.add('hidden');
  };

  window.saveCustomPlant = (e) => {
    if (e) e.preventDefault();
    const nameInput = document.getElementById('customPlantName');
    const iconInput = document.getElementById('customPlantIcon');
    const phMinInput = document.getElementById('customPlantPhMin');
    const phMaxInput = document.getElementById('customPlantPhMax');
    const humMinInput = document.getElementById('customPlantHumMin');
    const humMaxInput = document.getElementById('customPlantHumMax');
    const tempMinInput = document.getElementById('customPlantTempMin');
    const tempMaxInput = document.getElementById('customPlantTempMax');
    const notesInput = document.getElementById('customPlantNotes');

    const name = (nameInput?.value || '').trim();
    if (!name) return;

    const icon = iconInput?.value || '🌱';
    const phMin = parseFloat(phMinInput?.value || '5.5');
    const phMax = parseFloat(phMaxInput?.value || '6.5');
    const humMin = parseFloat(humMinInput?.value || '60');
    const humMax = parseFloat(humMaxInput?.value || '75');
    const tempMin = parseFloat(tempMinInput?.value || '20');
    const tempMax = parseFloat(tempMaxInput?.value || '28');
    const notes = (notesInput?.value || '').trim();

    if (phMin > phMax) {
      alert('pH Minimum tidak boleh lebih besar dari pH Maksimum!');
      return;
    }
    if (humMin > humMax) {
      alert('Kelembapan Minimum tidak boleh lebih besar dari Kelembapan Maksimum!');
      return;
    }
    if (tempMin > tempMax) {
      alert('Suhu Minimum tidak boleh lebih besar dari Suhu Maksimum!');
      return;
    }

    const customKey = 'custom_' + Date.now();
    const plantObj = {
      name: name,
      icon: icon,
      title: `${icon} Rekomendasi ${name} (Kustom)`,
      phMin: phMin,
      phMax: phMax,
      humMin: humMin,
      humMax: humMax,
      tempMin: tempMin,
      tempMax: tempMax,
      isCustom: true,
      desc: `
        <div class="space-y-1.5 bg-emerald-50/60 p-2.5 rounded-lg border border-emerald-200">
          <p class="font-bold text-emerald-950 text-xs">${icon} Parameter Khusus ${name}:</p>
          <div class="grid grid-cols-3 gap-2 text-center text-xs">
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">pH Nutrisi</span>
              <strong class="text-emerald-800 font-mono">${phMin.toFixed(1)} - ${phMax.toFixed(1)}</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Kelembapan</span>
              <strong class="text-emerald-800 font-mono">${humMin}% - ${humMax}%</strong>
            </div>
            <div class="p-1.5 bg-white rounded-lg border border-emerald-100 shadow-2xs">
              <span class="text-[10px] text-slate-500 block">Suhu Ideal</span>
              <strong class="text-emerald-800 font-mono">${tempMin.toFixed(1)} - ${tempMax.toFixed(1)}°C</strong>
            </div>
          </div>
          ${notes ? `
            <p class="text-[11px] text-slate-600 leading-snug">
              • <strong>Catatan Khusus:</strong> ${notes}
            </p>
          ` : `
            <p class="text-[11px] text-slate-500 italic leading-snug">
              • Tanaman kustom ditambahkan oleh pengguna. Parameter ambang batas otomatis diterapkan saat dipilih.
            </p>
          `}
        </div>
      `
    };

    // Simpan ke localStorage
    try {
      const saved = localStorage.getItem('pestguard_custom_plants');
      const customMap = saved ? JSON.parse(saved) : {};
      customMap[customKey] = plantObj;
      localStorage.setItem('pestguard_custom_plants', JSON.stringify(customMap));
    } catch (err) {
      console.warn('Gagal menyimpan tanaman kustom:', err);
    }

    closeAddCustomPlantModal();
    renderPlantPresetChips();
    selectPlantPreset(customKey, true);
  };

  window.deleteCustomPlant = (key) => {
    const preset = PLANT_PRESETS[key];
    const name = preset ? preset.name : 'tanaman';
    if (!confirm(`Apakah Anda yakin ingin menghapus tanaman kustom "${name}"?`)) return;

    try {
      const saved = localStorage.getItem('pestguard_custom_plants');
      const customMap = saved ? JSON.parse(saved) : {};
      delete customMap[key];
      localStorage.setItem('pestguard_custom_plants', JSON.stringify(customMap));
    } catch (err) {
      console.warn('Gagal menghapus tanaman kustom:', err);
    }

    delete PLANT_PRESETS[key];
    renderPlantPresetChips();
    selectPlantPreset('pakcoy', true);

    triggerWebsiteNotification('Tanaman Kustom Dihapus', `Tanaman "${name}" berhasil dihapus.`, 'info');
  };

  // Inisialisasi daftar kancing tanaman (built-in + kustom) & pulihkan pilihan terakhir user
  renderPlantPresetChips();
  window.refreshPlantPresetsUI = renderPlantPresetChips;
  window.selectPlantPresetUI = (k) => selectPlantPreset(k, false, true);

  // Wire tombol terapkan eksplisit jika user ingin klik tombol hijau
  const btnApplyCurrentPlant = document.getElementById('btnApplyCurrentPlantPreset');
  if (btnApplyCurrentPlant) {
    btnApplyCurrentPlant.addEventListener('click', () => {
      applyPresetValues(PLANT_PRESETS[currentSelectedPlantKey]);
    });
  }

  const savedPlantKey = localStorage.getItem('pestguard_selected_plant') || 'pakcoy';
  refreshPlantPresetsWithCustom();
  selectPlantPreset(PLANT_PRESETS[savedPlantKey] ? savedPlantKey : 'pakcoy', false, true);

  // Bersihkan Riwayat Peringatan
  if (btnClearHistory && historyList) {
    btnClearHistory.addEventListener('click', () => {
      historyList.innerHTML = `
        <div class="p-3 bg-emerald-50/70 border border-emerald-200/60 rounded-xl flex items-center justify-between">
          <div>
            <span class="font-bold text-emerald-800 block">Sistem Monitoring Aktif</span>
            <span class="text-slate-500 text-[11px]">Riwayat telah dibersihkan. Memantau sensor realtime...</span>
          </div>
          <span class="badge-pill-aman px-2.5 py-0.5 rounded-full text-[10px] font-bold">Aman</span>
        </div>
      `;
    });
  }
}

// ---------------------------------------------------------------------------
// 8. PENGATURAN JADWAL PENGAMBILAN & RETENSI DATA OTOMATIS
// ---------------------------------------------------------------------------
function initScheduleAndRetentionSettings() {
  const selectInterval = document.getElementById('selectCaptureInterval');
  const selectRetention = document.getElementById('selectRetentionDays');
  const btnSave = document.getElementById('btnSaveScheduleSettings');
  const btnPurge = document.getElementById('btnPurgeNow');
  const statusLabel = document.getElementById('intervalActiveStatus');
  const noticeBox = document.getElementById('purgeResultNotice');

  if (!selectInterval || !selectRetention) return;

  // 1. Muat pengaturan yang tersimpan dari server (tanpa cache, aman untuk retensi 0 = Jangan Hapus)
  async function loadScheduleSettings() {
    try {
      const res = await fetch('/api/settings/schedule?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.success) {
        const src = (data.settings && typeof data.settings === 'object') ? data.settings : data;
        const rawIv = data.capture_interval_minutes !== undefined ? data.capture_interval_minutes : src.capture_interval_minutes;
        const rawRt = data.retention_period_days !== undefined ? data.retention_period_days : src.retention_period_days;

        if (rawIv !== undefined && rawIv !== null) {
          selectInterval.value = String(rawIv);
          if (statusLabel) {
            statusLabel.innerHTML = `Status: Mengambil & mencatat data setiap <strong>${rawIv} menit</strong>.`;
          }
        }
        if (rawRt !== undefined && rawRt !== null && !Number.isNaN(parseInt(rawRt, 10))) {
          selectRetention.value = String(parseInt(rawRt, 10));
        }
        try {
          const curIv = parseInt(selectInterval.value, 10);
          const curRt = parseInt(selectRetention.value, 10);
          localStorage.setItem('pestguard_schedule_v1', JSON.stringify({
            capture_interval_minutes: Number.isNaN(curIv) ? 5 : curIv,
            retention_period_days: Number.isNaN(curRt) ? 0 : curRt
          }));
        } catch (e) {}
      }
    } catch (err) {
      console.warn('Gagal memuat jadwal settings:', err.message);
    }
  }

  // 2. Simpan pengaturan ke server + localStorage (+ jam patroli)
  if (btnSave) {
    btnSave.addEventListener('click', async () => {
      const intervalVal = parseInt(selectInterval.value, 10) || 5;
      const parsedRt = parseInt(selectRetention.value, 10);
      const retentionVal = Number.isNaN(parsedRt) ? 0 : Math.max(0, parsedRt);
      const origHtml = btnSave.innerHTML;
      btnSave.disabled = true;
      btnSave.innerHTML = '<i data-lucide="loader" class="w-4 h-4 animate-spin"></i> Menyimpan...';
      if (window.lucide) lucide.createIcons();

      try {
        try {
          localStorage.setItem('pestguard_schedule_v1', JSON.stringify({
            capture_interval_minutes: intervalVal,
            retention_period_days: retentionVal
          }));
        } catch (e) {}
        if (typeof window.saveAllUiPrefsNow === 'function') window.saveAllUiPrefsNow();

        const pStart = document.getElementById('settingsPatrolStartTime')?.value;
        const pEnd = document.getElementById('settingsPatrolEndTime')?.value;
        const reqs = [
          fetch('/api/settings/schedule', {
            method: 'POST',
            keepalive: true,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              capture_interval_minutes: intervalVal,
              retention_period_days: retentionVal
            })
          })
        ];
        if (pStart || pEnd) {
          reqs.push(
            fetch('/api/stepper/patrol', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                ...(pStart ? { startTime: pStart } : {}),
                ...(pEnd ? { endTime: pEnd } : {})
              })
            }).catch(() => {})
          );
        }
        const [res] = await Promise.all(reqs);
        const data = await res.json();
        if (data.success) {
          if (statusLabel) {
            statusLabel.innerHTML = `Status: Mengambil & mencatat data setiap <strong>${intervalVal} menit</strong>.`;
          }
          const retentionText = retentionVal === 0 
            ? 'disimpan selamanya (tidak dihapus otomatis)' 
            : `dibersihkan jika lebih dari ${retentionVal} hari`;
          triggerWebsiteNotification(
            'Pengaturan Jadwal Berhasil Disimpan!',
            `Sistem akan mencatat data tiap ${intervalVal} menit, dan riwayat ${retentionText}.`,
            'success'
          );
        } else {
          alert('Gagal menyimpan: ' + (data.error || 'Terjadi kesalahan'));
        }
      } catch (err) {
        alert('Gagal menghubungi server: ' + err.message);
      } finally {
        btnSave.disabled = false;
        btnSave.innerHTML = origHtml;
        if (window.lucide) lucide.createIcons();
      }
    });
  }

  // 3. Tombol Eksekusi Bersihkan Data Kedaluwarsa Sekarang
  if (btnPurge) {
    btnPurge.addEventListener('click', async () => {
      const retentionVal = parseInt(selectRetention.value, 10);
      const desc = retentionVal === 0 
        ? 'Retensi saat ini disetel ke Simpan Selamanya (0 Hari). Apakah Anda yakin ingin membiarkan atau memilih durasi retensi?'
        : `Apakah Anda yakin ingin membersihkan data sensor & foto yang berusia lebih dari ${retentionVal} hari? Tindakan ini permanen.`;
      
      if (!confirm(desc)) return;
      if (retentionVal === 0) return;

      const origHtml = btnPurge.innerHTML;
      btnPurge.disabled = true;
      btnPurge.innerHTML = '<i data-lucide="loader" class="w-3.5 h-3.5 animate-spin"></i> Membersihkan...';
      if (noticeBox) noticeBox.classList.add('hidden');
      if (window.lucide) lucide.createIcons();

      try {
        const res = await fetch('/api/settings/purge-now', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ retention_days: retentionVal })
        });
        const data = await res.json();
        if (data.success) {
          if (noticeBox) {
            noticeBox.classList.remove('hidden');
            noticeBox.className = 'p-3 rounded-xl text-xs bg-emerald-50 text-emerald-800 border border-emerald-200 text-center font-medium';
            noticeBox.innerHTML = `✅ <strong>Pembersihan Selesai:</strong> Berhasil menghapus <strong>${data.deleted_sensors}</strong> log sensor, <strong>${data.deleted_snapshots}</strong> log snapshot, dan <strong>${data.deleted_files}</strong> file foto lama (Batas: ${data.cutoff}).`;
          }
          triggerWebsiteNotification(
            'Pembersihan Data Berhasil',
            `Dibersihkan: ${data.deleted_sensors} sensor, ${data.deleted_snapshots} snapshot, ${data.deleted_files} file foto.`,
            'success'
          );
          if (typeof loadPhotosGallery === 'function') loadPhotosGallery();
          if (typeof loadSensorDataByPeriod === 'function') loadSensorDataByPeriod();
        } else {
          alert('Gagal membersihkan data: ' + (data.error || 'Terjadi kesalahan'));
        }
      } catch (err) {
        alert('Gagal menghubungi server: ' + err.message);
      } finally {
        btnPurge.disabled = false;
        btnPurge.innerHTML = origHtml;
        if (window.lucide) lucide.createIcons();
      }
    });
  }

  loadScheduleSettings();
}

// ---------------------------------------------------------------------------
// 9. INISIALISASI UTAMA SAAT HALAMAN SELESAI DIMUAT
// ---------------------------------------------------------------------------
// KONTROL 3 MOTOR STEPPER UNO Q (X1=D2/D3, X2=D4/D5, Y=D6/D7, LIMIT=A0/A1/A2)
// ---------------------------------------------------------------------------
function initStepperControls() {
  let isWaypointRunning = false;
  const wifiBadge = document.getElementById('stepperWifiBadge');
  const bleBadge = document.getElementById('stepperBleBadge');
  const btnZero = document.getElementById('btnStepperZero');
  const btnHome = document.getElementById('btnStepperHome');
  const btnEmergencyStop = document.getElementById('btnStepperEmergencyStop');
  const btnHomeCenter = document.getElementById('btnJogHomeCenter');
  const btnYPlus = document.getElementById('btnJogYPlus');
  const btnYMinus = document.getElementById('btnJogYMinus');
  const btnXMinus = document.getElementById('btnJogXMinus');
  const btnXPlus = document.getElementById('btnJogXPlus');
  const btnMoveTarget = document.getElementById('btnStepperMoveTarget');
  const stepSizeEl = document.getElementById('stepperStepSize');
  const speedSpsEl = document.getElementById('stepperSpeedSps');
  const chkInvertX2 = document.getElementById('chkInvertX2');
  const chkHoldMotors = document.getElementById('chkHoldMotors');
  const targetXEl = document.getElementById('stepperTargetX');
  const targetYEl = document.getElementById('stepperTargetY');
  const maxXEl = document.getElementById('stepperMaxX');
  const maxYEl = document.getElementById('stepperMaxY');

  if (!btnHome) return;

  function renderLimitCard(cardEl, pressed) {
    if (!cardEl) return;
    if (pressed) {
      cardEl.className = 'p-4 bg-rose-100 rounded-2xl border-2 border-rose-400 flex flex-col justify-between gap-3 transition-colors duration-200 shadow-xs';
    } else {
      cardEl.className = 'p-4 bg-slate-50/90 rounded-2xl border border-slate-200/80 flex flex-col justify-between gap-3 transition-colors duration-200';
    }
  }

  function updateStepperUI(state) {
    if (!state) return;
    const posXEl = document.getElementById('stepperPosXVal');
    const posYEl = document.getElementById('stepperPosYVal');
    const posM1El = document.getElementById('posM1Val');
    const posM2El = document.getElementById('posM2Val');
    const posM3El = document.getElementById('posM3Val');
    const lastCmdEl = document.getElementById('stepperLastCmdText');
    const noteEl = document.getElementById('stepperStatusNote');

    // Pemetaan sumbu fisik: X (Kiri/Kanan) = M3 (dy di UNO Q), Y (Atas/Bawah) = M1+M2 (dx di UNO Q)
    const uiPosX = state.m3_pos ?? state.y ?? 0;
    const uiPosY = state.m1_pos ?? state.x ?? 0;
    if (posXEl) posXEl.innerText = uiPosX;
    if (posYEl) posYEl.innerText = uiPosY;
    if (posM1El) posM1El.innerText = state.m1_pos ?? state.x ?? 0;
    if (posM2El) posM2El.innerText = state.m2_pos ?? state.x ?? 0;
    if (posM3El) posM3El.innerText = state.m3_pos ?? state.y ?? 0;
    if (lastCmdEl) lastCmdEl.innerText = state.lastCommand || '-';

    renderLimitCard(document.getElementById('cardMotor1'), Boolean(state.ls1));
    renderLimitCard(document.getElementById('cardMotor2'), Boolean(state.ls2));
    renderLimitCard(document.getElementById('cardMotor3'), Boolean(state.ls3));

    if (wifiBadge) {
      if (state.unoqOnline) {
        wifiBadge.innerText = `UNO Q Online${state.boardIp ? ' (' + state.boardIp + ')' : ''}${state.moving ? ' · Bergerak...' : ''}`;
        wifiBadge.className = 'text-[10px] bg-emerald-100 text-emerald-800 font-bold px-2.5 py-0.5 rounded-full border border-emerald-300';
      } else {
        wifiBadge.innerText = 'Menunggu UNO Q Wi-Fi...';
        wifiBadge.className = 'text-[10px] bg-amber-50 text-amber-700 font-bold px-2.5 py-0.5 rounded-full border border-amber-200';
      }
    }

    if (bleBadge) {
      if (state.espBleOnline) {
        bleBadge.innerText = 'Sensor Air BLE: Aktif';
        bleBadge.className = 'text-[10px] bg-teal-50 text-teal-800 font-bold px-2.5 py-0.5 rounded-full border border-teal-200';
      } else {
        bleBadge.innerText = 'Sensor Air BLE: --';
        bleBadge.className = 'text-[10px] bg-slate-100 text-slate-600 font-bold px-2.5 py-0.5 rounded-full border border-slate-200';
      }
    }

    if (noteEl && !isWaypointRunning) {
      noteEl.innerText = state.moving ? 'Motor sedang bergerak...' : (state.updatedAt ? `Update: ${state.updatedAt}` : '');
    }
  }

  async function sendStepperCommand(payload) {
    try {
      const fullPayload = {
        ...payload,
        maxX: maxXEl ? parseInt(maxXEl.value, 10) || 5000 : 5000,
        maxY: maxYEl ? parseInt(maxYEl.value, 10) || 5000 : 5000,
        stepSize: stepSizeEl ? parseInt(stepSizeEl.value, 10) || 200 : 200
      };

      // Jalur ULTRA-CEPAT di Cloud/Vercel: kirim langsung ke Firebase Singapore (~40 ms, lewati server USA!)
      const isLocalHost = ['localhost', '127.0.0.1'].includes(location.hostname) || /^\d+\.\d+\.\d+\.\d+$/.test(location.hostname);
      if (!isLocalHost) {
        const fbBase = 'https://pestguard-4d199-default-rtdb.asia-southeast1.firebasedatabase.app';
        const cmdId = `sc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
        const action = String(fullPayload.action || '').toLowerCase();
        const cmdObj = { id: cmdId, action, ts: Date.now() };
        if (action === 'home') cmdObj.axis = String(fullPayload.axis || 'all').toLowerCase();
        else if (action === 'jog') { cmdObj.dx = parseInt(fullPayload.dx || 0, 10) || 0; cmdObj.dy = parseInt(fullPayload.dy || 0, 10) || 0; }
        else if (action === 'move') {
          const tx = Math.max(0, parseInt(fullPayload.x || 0, 10) || 0);
          const ty = Math.max(0, parseInt(fullPayload.y || 0, 10) || 0);
          if (tx === 0 && ty === 0) { cmdObj.action = 'home'; cmdObj.axis = 'all'; }
          else { cmdObj.x = tx; cmdObj.y = ty; }
        }
        else if (action === 'motor') { cmdObj.motor = Math.max(0, Math.min(2, parseInt(fullPayload.motor || 0, 10) || 0)); cmdObj.steps = parseInt(fullPayload.steps || 0, 10) || 0; }
        else if (action === 'set_speed') cmdObj.speedSps = Math.max(20, Math.min(2000, parseInt(fullPayload.speedSps || 300, 10) || 300));
        else if (action === 'set_hold') cmdObj.hold = Boolean(fullPayload.hold);
        else if (action === 'set_invert_x2') cmdObj.invertX2 = Boolean(fullPayload.invertX2);

        if (action === 'stop') {
          await fetch(`${fbBase}/queue/stepper_commands.json`, { method: 'DELETE' }).catch(() => {});
        }
        await fetch(`${fbBase}/queue/stepper_commands/${cmdId}.json`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(cmdObj)
        });
        return;
      }

      const res = await fetch('/api/stepper/command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fullPayload)
      });
      const data = await res.json();
      if (data.success) {
        updateStepperUI(data.state);
      }
    } catch (err) {
      console.error('[Stepper] Error:', err);
    }
  }

  function refreshStepperStatus() {
    fetch('/api/stepper/status?t=' + Date.now(), { cache: 'no-store' })
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          updateStepperUI(d.state);
          if (d.patrol && typeof updatePatrolUI === 'function') {
            updatePatrolUI(d.patrol);
          }
        }
      })
      .catch(() => {});
  }
  refreshStepperStatus();
  setInterval(refreshStepperStatus, 1500);

  const getStep = () => parseInt(stepSizeEl ? stepSizeEl.value : '200', 10) || 200;

  btnHome.addEventListener('click', () => sendStepperCommand({ action: 'home', axis: 'all' }));
  if (btnHomeCenter) btnHomeCenter.addEventListener('click', () => sendStepperCommand({ action: 'home', axis: 'all' }));
  if (btnZero) btnZero.addEventListener('click', () => sendStepperCommand({ action: 'zero' }));
  if (btnEmergencyStop) btnEmergencyStop.addEventListener('click', () => sendStepperCommand({ action: 'stop' }));

  // X (Kiri/Kanan) -> M3 (dy), Y (Atas/Bawah) -> M1+M2 (dx; arah fisik Y sudah disesuaikan di sketch.ino)
  if (btnXPlus) btnXPlus.addEventListener('click', () => sendStepperCommand({ action: 'jog', dx: 0, dy: getStep() }));
  if (btnXMinus) btnXMinus.addEventListener('click', () => sendStepperCommand({ action: 'jog', dx: 0, dy: -getStep() }));
  if (btnYPlus) btnYPlus.addEventListener('click', () => sendStepperCommand({ action: 'jog', dx: getStep(), dy: 0 }));
  if (btnYMinus) btnYMinus.addEventListener('click', () => sendStepperCommand({ action: 'jog', dx: -getStep(), dy: 0 }));

  // Tombol tes individual per motor (M1: D2/D3, M2: D4/D5, M3: D6/D7)
  document.querySelectorAll('.btn-indiv-motor').forEach(btn => {
    btn.addEventListener('click', () => {
      const m = parseInt(btn.dataset.testMotor || '0', 10);
      const dir = parseInt(btn.dataset.testDir || '1', 10);
      sendStepperCommand({ action: 'motor', motor: m, steps: dir * getStep() });
    });
  });

  if (btnMoveTarget) {
    btnMoveTarget.addEventListener('click', () => {
      const tx = parseInt(targetXEl ? targetXEl.value : '0', 10) || 0;
      const ty = parseInt(targetYEl ? targetYEl.value : '0', 10) || 0;
      // UI X -> M3 (UNO Q y), UI Y -> M1+M2 (UNO Q x)
      sendStepperCommand({ action: 'move', x: ty, y: tx });
    });
  }

  if (speedSpsEl) {
    speedSpsEl.addEventListener('change', () => {
      sendStepperCommand({ action: 'set_speed', speedSps: parseInt(speedSpsEl.value, 10) || 300 });
    });
  }
  if (chkInvertX2) {
    chkInvertX2.addEventListener('change', () => {
      sendStepperCommand({ action: 'set_invert_x2', invertX2: chkInvertX2.checked });
    });
  }
  if (chkHoldMotors) {
    chkHoldMotors.addEventListener('change', () => {
      sendStepperCommand({ action: 'set_hold', hold: chkHoldMotors.checked });
    });
  }

  // ==================== MEMORI TITIK LOKASI & URUTAN FOTO ====================
  appState.stepperWaypoints = appState.stepperWaypoints || [];
  appState.photoLocations = appState.photoLocations || {};

  const wpNameInput = document.getElementById('waypointNameInput');
  const wpXInput = document.getElementById('waypointXInput');
  const wpYInput = document.getElementById('waypointYInput');
  const btnSaveWp = document.getElementById('btnSaveWaypoint');
  const btnRunSeq = document.getElementById('btnRunWaypointSequence');
  const btnRunSeqText = document.getElementById('btnRunWaypointSeqText');
  const wpListEl = document.getElementById('stepperWaypointsList');

  function renderWaypointsList() {
    if (!wpListEl) return;
    const list = appState.stepperWaypoints || [];
    if (list.length === 0) {
      wpListEl.innerHTML = `
        <div class="text-xs text-slate-400 text-center py-3 bg-white/70 rounded-xl border border-dashed border-slate-200">
          Belum ada titik lokasi tersimpan. Gerakkan X/Y atau isi koordinat di atas lalu klik "Simpan Titik".
        </div>
      `;
      return;
    }

    wpListEl.innerHTML = '';
    list.forEach((wp, idx) => {
      const row = document.createElement('div');
      row.className = 'flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 p-2.5 bg-white rounded-xl border border-indigo-100 shadow-2xs';
      row.innerHTML = `
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="w-6 h-6 rounded-lg bg-indigo-600 text-white text-xs font-extrabold flex items-center justify-center shrink-0">#${idx + 1}</span>
          <div class="truncate">
            <div class="text-xs font-bold text-slate-800 truncate">${wp.name}</div>
            <div class="text-[11px] font-mono text-slate-500">X: <strong class="text-indigo-700">${wp.x}</strong> | Y: <strong class="text-emerald-700">${wp.y}</strong></div>
          </div>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <button class="wp-move-btn px-2.5 py-1 bg-indigo-50 hover:bg-indigo-600 text-indigo-700 hover:text-white rounded-lg text-[11px] font-bold transition cursor-pointer" data-idx="${idx}" title="Gerak ke titik ini">Pindah</button>
          <button class="wp-up-btn p-1.5 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-lg text-xs transition cursor-pointer ${idx === 0 ? 'opacity-40 pointer-events-none' : ''}" data-idx="${idx}" title="Naikkan urutan">▲</button>
          <button class="wp-down-btn p-1.5 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-lg text-xs transition cursor-pointer ${idx === list.length - 1 ? 'opacity-40 pointer-events-none' : ''}" data-idx="${idx}" title="Turunkan urutan">▼</button>
          <button class="wp-del-btn p-1.5 bg-rose-50 hover:bg-rose-600 text-rose-600 hover:text-white rounded-lg text-xs transition cursor-pointer" data-idx="${idx}" title="Hapus titik">✕</button>
        </div>
      `;
      wpListEl.appendChild(row);
    });

    wpListEl.querySelectorAll('.wp-move-btn').forEach(b => {
      b.addEventListener('click', () => {
        const wp = appState.stepperWaypoints[parseInt(b.dataset.idx, 10)];
        if (wp) sendStepperCommand({ action: 'move', x: wp.y, y: wp.x });
      });
    });

    wpListEl.querySelectorAll('.wp-up-btn').forEach(b => {
      b.addEventListener('click', async () => {
        const i = parseInt(b.dataset.idx, 10);
        if (i > 0) {
          const arr = appState.stepperWaypoints;
          [arr[i - 1], arr[i]] = [arr[i], arr[i - 1]];
          await persistWaypoints();
        }
      });
    });

    wpListEl.querySelectorAll('.wp-down-btn').forEach(b => {
      b.addEventListener('click', async () => {
        const i = parseInt(b.dataset.idx, 10);
        const arr = appState.stepperWaypoints;
        if (i < arr.length - 1) {
          [arr[i], arr[i + 1]] = [arr[i + 1], arr[i]];
          await persistWaypoints();
        }
      });
    });

    wpListEl.querySelectorAll('.wp-del-btn').forEach(b => {
      b.addEventListener('click', async () => {
        const i = parseInt(b.dataset.idx, 10);
        const wp = appState.stepperWaypoints[i];
        const label = wp ? `${wp.name} (X:${wp.x}, Y:${wp.y})` : `Titik #${i + 1}`;
        if (!confirm(`Yakin ingin menghapus titik lokasi "${label}"?`)) return;
        appState.stepperWaypoints.splice(i, 1);
        await persistWaypoints();
      });
    });
  }

  async function persistWaypoints() {
    try {
      const res = await fetch('/api/stepper/waypoints', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ waypoints: appState.stepperWaypoints })
      });
      const data = await res.json();
      if (data.success) {
        appState.stepperWaypoints = data.waypoints || [];
        renderWaypointsList();
      }
    } catch (e) {
      console.error('[Waypoints] Gagal simpan:', e);
    }
  }

  // Load memori titik & lokasi foto dari server
  fetch('/api/stepper/waypoints')
    .then(r => r.json())
    .then(d => {
      if (d.success) {
        appState.stepperWaypoints = d.waypoints || [];
        appState.photoLocations = d.photoLocations || {};
        renderWaypointsList();
        if (typeof renderPhotosGalleryView === 'function' && loadedPhotosData && loadedPhotosData.length > 0) {
          renderPhotosGalleryView();
        }
      }
    })
    .catch(() => {});

  if (btnSaveWp) {
    btnSaveWp.addEventListener('click', async () => {
      const nextNum = (appState.stepperWaypoints?.length || 0) + 1;
      const name = (wpNameInput?.value || '').trim() || `Pot / Titik ${nextNum}`;
      const x = Math.max(0, parseInt(wpXInput?.value || '0', 10) || 0);
      const y = Math.max(0, parseInt(wpYInput?.value || '0', 10) || 0);
      appState.stepperWaypoints.push({ id: `wp_${Date.now()}`, order: nextNum, name, x, y });
      if (wpNameInput) wpNameInput.value = '';
      await persistWaypoints();
    });
  }

  const btnClearAllWp = document.getElementById('btnClearAllWaypoints');
  if (btnClearAllWp) {
    btnClearAllWp.addEventListener('click', async () => {
      const total = (appState.stepperWaypoints || []).length;
      if (total === 0) return;
      if (!confirm(`Yakin ingin menghapus SEMUA ${total} titik lokasi tersimpan?`)) return;
      appState.stepperWaypoints = [];
      await persistWaypoints();
    });
  }

  const chkPatrolEnabled = document.getElementById('chkPatrolEnabled');
  const selectPatrolInterval = document.getElementById('selectPatrolInterval');
  const chkPatrolReturnHome = document.getElementById('chkPatrolReturnHome');
  const patrolStartTimeEl = document.getElementById('patrolStartTime');
  const patrolEndTimeEl = document.getElementById('patrolEndTime');
  const settingsPatrolStartEl = document.getElementById('settingsPatrolStartTime');
  const settingsPatrolEndEl = document.getElementById('settingsPatrolEndTime');
  const patrolLiveStatusEl = document.getElementById('patrolLiveStatus');

  function applyPatrolCfgOnly(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    if (chkPatrolEnabled && cfg.enabled !== undefined && document.activeElement !== chkPatrolEnabled) {
      chkPatrolEnabled.checked = Boolean(cfg.enabled);
    }
    if (selectPatrolInterval && cfg.intervalMinutes && document.activeElement !== selectPatrolInterval) {
      selectPatrolInterval.value = String(cfg.intervalMinutes);
    }
    if (chkPatrolReturnHome && cfg.returnHome !== undefined && document.activeElement !== chkPatrolReturnHome) {
      chkPatrolReturnHome.checked = cfg.returnHome !== false;
    }
    if (cfg.startTime) {
      if (patrolStartTimeEl && document.activeElement !== patrolStartTimeEl) patrolStartTimeEl.value = cfg.startTime;
      if (settingsPatrolStartEl && document.activeElement !== settingsPatrolStartEl) settingsPatrolStartEl.value = cfg.startTime;
    }
    if (cfg.endTime) {
      if (patrolEndTimeEl && document.activeElement !== patrolEndTimeEl) patrolEndTimeEl.value = cfg.endTime;
      if (settingsPatrolEndEl && document.activeElement !== settingsPatrolEndEl) settingsPatrolEndEl.value = cfg.endTime;
    }
  }

  try {
    const cachedPatrol = JSON.parse(localStorage.getItem('pestguard_patrol_cfg_v1') || 'null');
    if (cachedPatrol) applyPatrolCfgOnly(cachedPatrol);
  } catch (e) {}

  function updatePatrolUI(patrol) {
    if (!patrol) return;
    const cfg = patrol.config || {};
    const st = patrol.state || {};
    const wasRunning = isWaypointRunning;
    isWaypointRunning = Boolean(st.running);

    if (wasRunning && !isWaypointRunning && typeof loadPhotosFromServer === 'function') {
      loadPhotosFromServer();
    }

    applyPatrolCfgOnly(cfg);
    if (Object.keys(cfg).length > 0) {
      try { localStorage.setItem('pestguard_patrol_cfg_v1', JSON.stringify(cfg)); } catch (e) {}
    }

    if (btnRunSeqText) {
      btnRunSeqText.innerText = isWaypointRunning ? 'Hentikan Patroli' : 'Jalankan Urutan & Foto';
    }
    if (btnRunSeq) {
      btnRunSeq.className = isWaypointRunning
        ? 'px-4 py-2 bg-rose-600 hover:bg-rose-500 text-white font-bold text-xs rounded-xl transition flex items-center gap-1.5 shadow-sm cursor-pointer shrink-0'
        : 'px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs rounded-xl transition flex items-center gap-1.5 shadow-sm cursor-pointer shrink-0';
    }

    if (patrolLiveStatusEl) {
      if (st.running) {
        patrolLiveStatusEl.innerText = st.statusText || 'Patroli sedang berjalan...';
        patrolLiveStatusEl.className = 'font-bold text-amber-600';
      } else if (cfg.enabled && String(st.statusText || '').startsWith('Menunggu jam aktif')) {
        patrolLiveStatusEl.innerText = st.statusText;
        patrolLiveStatusEl.className = 'font-semibold text-slate-600';
      } else if (cfg.enabled && st.nextRunTs > Date.now()) {
        const nextStr = new Date(st.nextRunTs).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
        patrolLiveStatusEl.innerText = `Aktif (${cfg.startTime || '07:00'}–${cfg.endTime || '17:00'}) · Berikutnya pukul ${nextStr}`;
        patrolLiveStatusEl.className = 'font-semibold text-emerald-700';
      } else {
        patrolLiveStatusEl.innerText = st.statusText || 'Nonaktif (Manual)';
        patrolLiveStatusEl.className = 'font-semibold text-slate-500';
      }
    }
  }

  async function savePatrolConfig(extra = {}) {
    try {
      const startVal = extra.startTime || (patrolStartTimeEl ? patrolStartTimeEl.value : '') || (settingsPatrolStartEl ? settingsPatrolStartEl.value : '') || '07:00';
      const endVal = extra.endTime || (patrolEndTimeEl ? patrolEndTimeEl.value : '') || (settingsPatrolEndEl ? settingsPatrolEndEl.value : '') || '17:00';
      if (extra.startTime) {
        if (patrolStartTimeEl) patrolStartTimeEl.value = extra.startTime;
        if (settingsPatrolStartEl) settingsPatrolStartEl.value = extra.startTime;
      }
      if (extra.endTime) {
        if (patrolEndTimeEl) patrolEndTimeEl.value = extra.endTime;
        if (settingsPatrolEndEl) settingsPatrolEndEl.value = extra.endTime;
      }
      const nextCfg = {
        enabled: chkPatrolEnabled ? chkPatrolEnabled.checked : false,
        intervalMinutes: selectPatrolInterval ? parseInt(selectPatrolInterval.value, 10) || 60 : 60,
        returnHome: chkPatrolReturnHome ? chkPatrolReturnHome.checked : true,
        startTime: startVal,
        endTime: endVal,
        ...extra
      };
      if (!extra.action) {
        try { localStorage.setItem('pestguard_patrol_cfg_v1', JSON.stringify(nextCfg)); } catch (e) {}
        if (typeof window.saveAllUiPrefsNow === 'function') window.saveAllUiPrefsNow();
      }
      const res = await fetch('/api/stepper/patrol', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(nextCfg)
      });
      const data = await res.json();
      if (data.success) {
        updatePatrolUI({ config: data.config, state: data.state });
      } else if (data.error) {
        alert(data.error);
      }
    } catch (e) {
      console.error('[Patrol] Gagal update:', e);
    }
  }

  if (chkPatrolEnabled) chkPatrolEnabled.addEventListener('change', () => savePatrolConfig());
  if (selectPatrolInterval) selectPatrolInterval.addEventListener('change', () => savePatrolConfig());
  if (chkPatrolReturnHome) chkPatrolReturnHome.addEventListener('change', () => savePatrolConfig());
  if (patrolStartTimeEl) patrolStartTimeEl.addEventListener('change', () => savePatrolConfig({ startTime: patrolStartTimeEl.value }));
  if (patrolEndTimeEl) patrolEndTimeEl.addEventListener('change', () => savePatrolConfig({ endTime: patrolEndTimeEl.value }));
  if (settingsPatrolStartEl) settingsPatrolStartEl.addEventListener('change', () => savePatrolConfig({ startTime: settingsPatrolStartEl.value }));
  if (settingsPatrolEndEl) settingsPatrolEndEl.addEventListener('change', () => savePatrolConfig({ endTime: settingsPatrolEndEl.value }));

  if (btnRunSeq) {
    btnRunSeq.addEventListener('click', async () => {
      if (isWaypointRunning) {
        await savePatrolConfig({ action: 'stop' });
        return;
      }
      const list = appState.stepperWaypoints || [];
      if (list.length === 0) {
        alert('Tambahkan minimal 1 titik lokasi terlebih dahulu.');
        return;
      }
      await savePatrolConfig({ action: 'start' });
    });
  }
}

// ---------------------------------------------------------------------------
document.addEventListener('DOMContentLoaded', () => {
  // 1. Inisialisasi ikon Lucide
  if (window.lucide) {
    lucide.createIcons();
  }

  // 2. Setup Navigasi Sidebar & Galeri Foto
  initNavigation();
  initSidebarToggle();
  initPhotoGalleryControls();
  initAiChatAssistant();
  initThresholdControls();
  initScheduleAndRetentionSettings();
  initStepperControls();

  // 3. Setup Tabel & Filter Data Sensor (Default: MySQL sensor_logs)
  initSensorTableControls();
  loadSensorDataByPeriod();

  // 4. Setup Grafik Chart.js
  initCharts();

  // 5. Setup IP ESP32 & Polling Sensor
  initIpControls();
  startPolling();

  // 6. Setup Live Streaming & Kamera OV3660
  initLiveCameraModule();

  // 8. Auto-refresh data tabel MySQL setiap 5 detik bila di mode Real-Time
  setInterval(() => {
    if (appState.period === 'realtime') {
      fetchRawHistoryData();
    }
  }, 5000);

  // Initial update dengan data default
  updateDashboardUI(appState.currentData);
});


// Global exports for inline HTML onclick handlers
window.openDeletePhotosModal = openDeletePhotosModal;
window.closeDeletePhotosModal = closeDeletePhotosModal;
window.showPhotosDeleteConfirmStep = showPhotosDeleteConfirmStep;
window.backToPhotosDeleteStep1 = backToPhotosDeleteStep1;
window.executeDeletePhotos = executeDeletePhotos;
window.deleteSingleSnapshot = deleteSingleSnapshot;
window.openDeleteSensorDataModal = openDeleteSensorDataModal;
window.closeDeleteSensorDataModal = closeDeleteSensorDataModal;
window.showSensorDeleteConfirmStep = showSensorDeleteConfirmStep;
window.backToSensorDeleteStep1 = backToSensorDeleteStep1;
window.executeDeleteSensorData = executeDeleteSensorData;
window.deleteSingleSensorRow = deleteSingleSensorRow;

// ============================================================================
// PERSISTENSI SEMUA SETTINGAN WEB (LOCALSTORAGE + FIREBASE CLOUD /api/ui-prefs)
// ============================================================================
function initPersistentUiPrefs() {
  const LS_KEY = 'pestguard_ui_prefs_v1';

  const stepperValIds = [
    ['stepSize', 'stepperStepSize'],
    ['speedSps', 'stepperSpeedSps'],
    ['maxX', 'stepperMaxX'],
    ['maxY', 'stepperMaxY'],
    ['targetX', 'stepperTargetX'],
    ['targetY', 'stepperTargetY']
  ];
  const stepperChkIds = [
    ['hold', 'chkHoldMotors'],
    ['invertX2', 'chkInvertX2']
  ];

  function applyPrefsToDom(prefs) {
    if (!prefs || typeof prefs !== 'object') return;
    const sp = prefs.stepperPrefs || {};
    stepperValIds.forEach(([k, id]) => {
      const el = document.getElementById(id);
      if (el && sp[k] !== undefined && sp[k] !== null && sp[k] !== '') {
        el.value = String(sp[k]);
      }
    });
    stepperChkIds.forEach(([k, id]) => {
      const el = document.getElementById(id);
      if (el && sp[k] !== undefined) {
        el.checked = Boolean(sp[k]);
      }
    });

    const th = prefs.thresholds || {};
    if (Object.keys(th).length > 0) {
      appState.thresholds = { ...appState.thresholds, ...th };
      try { localStorage.setItem('pestguard_thresholds', JSON.stringify(appState.thresholds)); } catch (e) {}
      const mapNum = [
        ['phMin', 'settingPhMin'],
        ['phMax', 'settingPhMax'],
        ['humMin', 'settingHumMin'],
        ['humMax', 'settingHumMax'],
        ['tempMin', 'settingTempMin'],
        ['tempMax', 'settingTempMax']
      ];
      mapNum.forEach(([k, id]) => {
        const el = document.getElementById(id);
        if (el && th[k] !== undefined && th[k] !== null && !isNaN(Number(th[k]))) el.value = String(th[k]);
      });
      const elWeb = document.getElementById('settingWebNotification');
      if (elWeb && th.webAlert !== undefined) elWeb.checked = Boolean(th.webAlert);
      const elSnd = document.getElementById('settingSoundAlert');
      if (elSnd && th.soundAlert !== undefined) elSnd.checked = Boolean(th.soundAlert);
      if (typeof renderSensorTableRows === 'function' && Array.isArray(appState.rawHistory) && appState.rawHistory.length > 0 && appState.period === 'realtime') {
        renderSensorTableRows(filterSensorData(appState.rawHistory, true), true);
      }
    }

    const cp = prefs.cameraPrefs || {};
    if (Object.keys(cp).length > 0) {
      document.querySelectorAll('.cam-ctrl-select').forEach(sel => {
        const v = sel.getAttribute('data-cam-var');
        if (v && cp[v] !== undefined && cp[v] !== null) {
          sel.value = String(cp[v]);
          try { localStorage.setItem(`cam_setting_${v}`, String(cp[v])); } catch (e) {}
        }
      });
      document.querySelectorAll('.cam-ctrl-range').forEach(range => {
        const v = range.getAttribute('data-cam-var');
        if (v && cp[v] !== undefined && cp[v] !== null) {
          range.value = String(cp[v]);
          const badge = document.getElementById(`val_${v}`);
          if (badge) badge.innerText = String(cp[v]);
          try { localStorage.setItem(`cam_setting_${v}`, String(cp[v])); } catch (e) {}
        }
      });
      document.querySelectorAll('.cam-ctrl-check').forEach(chk => {
        const v = chk.getAttribute('data-cam-var');
        if (v && cp[v] !== undefined && cp[v] !== null) {
          const checked = cp[v] === true || cp[v] === 1 || cp[v] === '1' || cp[v] === 'true';
          chk.checked = checked;
          try { localStorage.setItem(`cam_setting_${v}`, checked ? '1' : '0'); } catch (e) {}
        }
      });
    }

    if (prefs.espIp && typeof prefs.espIp === 'string' && prefs.espIp.trim()) {
      const cleanIp = prefs.espIp.trim();
      appState.espIp = cleanIp;
      const elSetIp = document.getElementById('settingsEspIp');
      const elTopIp = document.getElementById('topNavIpInput');
      if (elSetIp && document.activeElement !== elSetIp) elSetIp.value = cleanIp;
      if (elTopIp && document.activeElement !== elTopIp) elTopIp.value = cleanIp;
      try { localStorage.setItem('pestguard_esp32_ip', cleanIp); } catch (e) {}
    }

    // Pulihkan Jadwal Sensor & Retensi Data (termasuk 0 = Jangan Hapus Otomatis!)
    const sc = prefs.schedulePrefs || {};
    const selCapEl = document.getElementById('selectCaptureInterval');
    const selRetEl = document.getElementById('selectRetentionDays');
    const stLblEl = document.getElementById('intervalActiveStatus');
    if (sc.capture_interval_minutes !== undefined && sc.capture_interval_minutes !== null && selCapEl) {
      selCapEl.value = String(sc.capture_interval_minutes);
      if (stLblEl) {
        stLblEl.innerHTML = `Status: Mengambil & mencatat data setiap <strong>${sc.capture_interval_minutes} menit</strong>.`;
      }
    }
    if (sc.retention_period_days !== undefined && sc.retention_period_days !== null && !Number.isNaN(parseInt(sc.retention_period_days, 10)) && selRetEl) {
      selRetEl.value = String(parseInt(sc.retention_period_days, 10));
    }
    if (sc.capture_interval_minutes !== undefined || sc.retention_period_days !== undefined) {
      try {
        const curIv = selCapEl ? parseInt(selCapEl.value, 10) : 5;
        const curRt = selRetEl ? parseInt(selRetEl.value, 10) : 0;
        localStorage.setItem('pestguard_schedule_v1', JSON.stringify({
          capture_interval_minutes: Number.isNaN(curIv) ? 5 : curIv,
          retention_period_days: Number.isNaN(curRt) ? 0 : curRt
        }));
      } catch (e) {}
    }

    // Pulihkan Konfigurasi Patroli & Jam Operasional
    const pp = prefs.patrolPrefs || {};
    if (Object.keys(pp).length > 0) {
      const pEn = document.getElementById('chkPatrolEnabled');
      const pIv = document.getElementById('selectPatrolInterval');
      const pRh = document.getElementById('chkPatrolReturnHome');
      const pS1 = document.getElementById('patrolStartTime');
      const pE1 = document.getElementById('patrolEndTime');
      const pS2 = document.getElementById('settingsPatrolStartTime');
      const pE2 = document.getElementById('settingsPatrolEndTime');
      if (pEn && pp.enabled !== undefined) pEn.checked = Boolean(pp.enabled);
      if (pIv && pp.intervalMinutes) pIv.value = String(pp.intervalMinutes);
      if (pRh && pp.returnHome !== undefined) pRh.checked = pp.returnHome !== false;
      if (pp.startTime) {
        if (pS1 && document.activeElement !== pS1) pS1.value = pp.startTime;
        if (pS2 && document.activeElement !== pS2) pS2.value = pp.startTime;
      }
      if (pp.endTime) {
        if (pE1 && document.activeElement !== pE1) pE1.value = pp.endTime;
        if (pE2 && document.activeElement !== pE2) pE2.value = pp.endTime;
      }
    }

    // Pulihkan Notifikasi Push Air Mati (ntfy)
    const wp = prefs.waterAlertPrefs || {};
    if (Object.keys(wp).length > 0) {
      const wTop = document.getElementById('waterAlertTopicInput');
      const wDel = document.getElementById('waterAlertDelayInput');
      const wCol = document.getElementById('waterAlertCooldownInput');
      const wEn = document.getElementById('chkWaterAlertEnabled');
      const wRec = document.getElementById('chkWaterAlertRecover');
      if (wTop && wp.ntfyTopic !== undefined && document.activeElement !== wTop) wTop.value = wp.ntfyTopic || '';
      if (wDel && wp.delaySeconds !== undefined && document.activeElement !== wDel) wDel.value = String(wp.delaySeconds);
      if (wCol && wp.cooldownMinutes !== undefined && document.activeElement !== wCol) wCol.value = String(wp.cooldownMinutes);
      if (wEn && wp.enabled !== undefined) wEn.checked = wp.enabled !== false;
      if (wRec && wp.notifyOnRecover !== undefined) wRec.checked = wp.notifyOnRecover !== false;
    }

    // Pulihkan Preset Tanaman Hidroponik & Tanaman Kustom
    const pl = prefs.plantPrefs || {};
    if (pl.customPlants && typeof pl.customPlants === 'object') {
      try {
        localStorage.setItem('pestguard_custom_plants', JSON.stringify(pl.customPlants));
        if (typeof window.refreshPlantPresetsUI === 'function') window.refreshPlantPresetsUI();
      } catch (e) {}
    }
    if (pl.selectedPlantKey && typeof pl.selectedPlantKey === 'string') {
      try {
        localStorage.setItem('pestguard_selected_plant', pl.selectedPlantKey);
        if (typeof window.selectPlantPresetUI === 'function') window.selectPlantPresetUI(pl.selectedPlantKey);
      } catch (e) {}
    }
  }

  function collectCurrentPrefs() {
    const stepperPrefs = {};
    stepperValIds.forEach(([k, id]) => {
      const el = document.getElementById(id);
      if (el) stepperPrefs[k] = el.value;
    });
    stepperChkIds.forEach(([k, id]) => {
      const el = document.getElementById(id);
      if (el) stepperPrefs[k] = Boolean(el.checked);
    });
    const thresholds = {
      phMin: parseFloat(document.getElementById('settingPhMin')?.value ?? appState.thresholds.phMin),
      phMax: parseFloat(document.getElementById('settingPhMax')?.value ?? appState.thresholds.phMax),
      humMin: parseFloat(document.getElementById('settingHumMin')?.value ?? appState.thresholds.humMin),
      humMax: parseFloat(document.getElementById('settingHumMax')?.value ?? appState.thresholds.humMax),
      tempMin: parseFloat(document.getElementById('settingTempMin')?.value ?? appState.thresholds.tempMin),
      tempMax: parseFloat(document.getElementById('settingTempMax')?.value ?? appState.thresholds.tempMax),
      webAlert: Boolean(document.getElementById('settingWebNotification')?.checked ?? true),
      soundAlert: Boolean(document.getElementById('settingSoundAlert')?.checked ?? true)
    };
    const cameraPrefs = {};
    document.querySelectorAll('.cam-ctrl-select, .cam-ctrl-range').forEach(el => {
      const v = el.getAttribute('data-cam-var');
      if (v) cameraPrefs[v] = el.value;
    });
    document.querySelectorAll('.cam-ctrl-check').forEach(chk => {
      const v = chk.getAttribute('data-cam-var');
      if (v) cameraPrefs[v] = chk.checked ? '1' : '0';
    });

    const rawIv = parseInt(document.getElementById('selectCaptureInterval')?.value || '5', 10);
    const rawRt = parseInt(document.getElementById('selectRetentionDays')?.value ?? '0', 10);
    const schedulePrefs = {
      capture_interval_minutes: Number.isNaN(rawIv) ? 5 : Math.max(1, rawIv),
      retention_period_days: Number.isNaN(rawRt) ? 0 : Math.max(0, rawRt)
    };

    const patrolPrefs = {
      enabled: Boolean(document.getElementById('chkPatrolEnabled')?.checked),
      intervalMinutes: parseInt(document.getElementById('selectPatrolInterval')?.value || '60', 10) || 60,
      returnHome: document.getElementById('chkPatrolReturnHome') ? Boolean(document.getElementById('chkPatrolReturnHome').checked) : true,
      startTime: document.getElementById('settingsPatrolStartTime')?.value || document.getElementById('patrolStartTime')?.value || '07:00',
      endTime: document.getElementById('settingsPatrolEndTime')?.value || document.getElementById('patrolEndTime')?.value || '17:00'
    };

    const rawWDelay = parseInt(document.getElementById('waterAlertDelayInput')?.value || '15', 10);
    const rawWCool = parseInt(document.getElementById('waterAlertCooldownInput')?.value || '10', 10);
    const waterAlertPrefs = {
      ntfyTopic: (document.getElementById('waterAlertTopicInput')?.value || '').trim(),
      delaySeconds: Number.isNaN(rawWDelay) ? 15 : Math.max(3, rawWDelay),
      cooldownMinutes: Number.isNaN(rawWCool) ? 10 : Math.max(1, rawWCool),
      enabled: document.getElementById('chkWaterAlertEnabled') ? Boolean(document.getElementById('chkWaterAlertEnabled').checked) : true,
      notifyOnRecover: document.getElementById('chkWaterAlertRecover') ? Boolean(document.getElementById('chkWaterAlertRecover').checked) : true
    };

    let customPlants = {};
    try { customPlants = JSON.parse(localStorage.getItem('pestguard_custom_plants') || '{}') || {}; } catch (e) {}
    const plantPrefs = {
      selectedPlantKey: localStorage.getItem('pestguard_selected_plant') || 'pakcoy',
      customPlants
    };

    const espIp = (document.getElementById('settingsEspIp')?.value || document.getElementById('topNavIpInput')?.value || appState.espIp || '192.168.18.63').trim();
    return { stepperPrefs, thresholds, cameraPrefs, schedulePrefs, patrolPrefs, waterAlertPrefs, plantPrefs, espIp };
  }

  let saveDebounceTimer = null;
  function saveAllPrefsNow() {
    if (saveDebounceTimer) {
      clearTimeout(saveDebounceTimer);
      saveDebounceTimer = null;
    }
    const prefs = collectCurrentPrefs();
    appState.thresholds = { ...appState.thresholds, ...prefs.thresholds };
    if (prefs.espIp) appState.espIp = prefs.espIp;
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(prefs));
      localStorage.setItem('pestguard_thresholds', JSON.stringify(prefs.thresholds));
      localStorage.setItem('pestguard_schedule_v1', JSON.stringify(prefs.schedulePrefs));
      if (prefs.espIp) localStorage.setItem('pestguard_esp32_ip', prefs.espIp);
    } catch (e) {}
    fetch('/api/ui-prefs', {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(prefs)
    }).catch(() => {});
  }
  function saveAllPrefsDebounced() {
    if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
    saveDebounceTimer = setTimeout(saveAllPrefsNow, 250);
  }
  window.saveAllUiPrefsNow = saveAllPrefsNow;

  // 1. Terapkan segera dari localStorage (0ms) sebelum frame pertama dirender
  try {
    const cachedSched = JSON.parse(localStorage.getItem('pestguard_schedule_v1') || 'null');
    const selCap = document.getElementById('selectCaptureInterval');
    const selRet = document.getElementById('selectRetentionDays');
    const statusLbl = document.getElementById('intervalActiveStatus');
    if (cachedSched) {
      if (selCap && cachedSched.capture_interval_minutes !== undefined) {
        selCap.value = String(cachedSched.capture_interval_minutes);
        if (statusLbl) statusLbl.innerHTML = `Status: Mengambil & mencatat data setiap <strong>${cachedSched.capture_interval_minutes} menit</strong>.`;
      }
      if (selRet && cachedSched.retention_period_days !== undefined && cachedSched.retention_period_days !== null && !Number.isNaN(parseInt(cachedSched.retention_period_days, 10))) {
        selRet.value = String(parseInt(cachedSched.retention_period_days, 10));
      }
    }
  } catch (e) {}

  try {
    const cached = localStorage.getItem(LS_KEY);
    if (cached) applyPrefsToDom(JSON.parse(cached));
  } catch (e) {}

  // 2. Sinkronkan dari Firebase Cloud (/api/ui-prefs) tanpa cache agar sama di semua HP & browser
  fetch('/api/ui-prefs?t=' + Date.now(), { cache: 'no-store' })
    .then(r => r.json())
    .then(d => {
      if (d && d.success && d.prefs && Object.keys(d.prefs).length > 0) {
        applyPrefsToDom(d.prefs);
        try { localStorage.setItem(LS_KEY, JSON.stringify(d.prefs)); } catch (e) {}
      }
    })
    .catch(() => {});

  // 3. Auto-simpan LANGSUNG (keepalive) setiap kali user mengubah settingan APA PUN di web
  const thresholdIds = [
    'settingPhMin', 'settingPhMax', 'settingHumMin', 'settingHumMax',
    'settingTempMin', 'settingTempMax', 'settingWebNotification', 'settingSoundAlert'
  ];
  [...stepperValIds.map(x => x[1]), ...stepperChkIds.map(x => x[1]), ...thresholdIds, 'settingsEspIp', 'topNavIpInput'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('change', saveAllPrefsNow);
      if (el.type !== 'checkbox') el.addEventListener('input', saveAllPrefsDebounced);
    }
  });
  document.querySelectorAll('.cam-ctrl-select, .cam-ctrl-range, .cam-ctrl-check').forEach((el) => {
    el.addEventListener('change', saveAllPrefsNow);
    if (el.classList.contains('cam-ctrl-range')) el.addEventListener('input', saveAllPrefsDebounced);
  });
  const btnResetCam = document.getElementById('btnResetSafeCam');
  if (btnResetCam) {
    btnResetCam.addEventListener('click', () => setTimeout(saveAllPrefsNow, 80));
  }
  const btnSaveTh = document.getElementById('btnSaveThresholdSettings');
  if (btnSaveTh) {
    btnSaveTh.addEventListener('click', () => saveAllPrefsNow());
  }

  // Auto-simpan Frekuensi Sensor & Retensi Data saat dropdown diubah (aman untuk nilai 0 = Jangan Hapus!)
  const selCap = document.getElementById('selectCaptureInterval');
  const selRet = document.getElementById('selectRetentionDays');
  const statusLbl = document.getElementById('intervalActiveStatus');
  const saveSchedAuto = () => {
    const iv = parseInt(selCap?.value || '5', 10) || 5;
    const rt = parseInt(selRet?.value ?? '0', 10);
    const cleanRt = Number.isNaN(rt) ? 0 : Math.max(0, rt);
    if (statusLbl) {
      statusLbl.innerHTML = `Status: Mengambil & mencatat data setiap <strong>${iv} menit</strong>.`;
    }
    try { localStorage.setItem('pestguard_schedule_v1', JSON.stringify({ capture_interval_minutes: iv, retention_period_days: cleanRt })); } catch (e) {}
    saveAllPrefsNow();
    fetch('/api/settings/schedule', {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capture_interval_minutes: iv, retention_period_days: cleanRt })
    }).catch(() => {});
  };
  if (selCap) selCap.addEventListener('change', saveSchedAuto);
  if (selRet) selRet.addEventListener('change', saveSchedAuto);
}
document.addEventListener('DOMContentLoaded', initPersistentUiPrefs);
