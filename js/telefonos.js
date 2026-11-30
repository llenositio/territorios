import { supabase } from './supabase.js';
import { state, isAdmin } from './state.js';
import { showToast, formatRelativeDate, escapeHtml } from './ui-helpers.js';

const BATCH_SIZE = 10;
const TOP_PACKAGES_LIMIT = 10;
const LOCK_TTL_MS = 30 * 60 * 1000; // 30 min de inactividad libera bloqueo vencido
const SKIP_DURATION_MS = 15 * 60 * 1000;

let activePackages = []; // Top 10 paquetes activos ordenados por antigüedad
let packageLocksMap = new Map(); // package_number -> lock row
let selectedPackageNumber = null; // null = vista Top 10 paquetes; número = vista enfocada
let currentPackagePhones = [];
let allPackagePhones = [];
let handledInSessionIds = new Set(); // IDs ya trabajados (Atendió / No atendió) en la sesión actual del paquete
let assignedDncBatches = []; // Lotes DNC asignados al usuario actual
let selectedDncBatchId = null;
let dncBatchPhones = [];
let selectedSubId = 'ALL';
let showImportBox = false;
let totalActivePool = 0;
let skipTimer = null;
let lastRenderedContainer = null;

function getCurrentUserName() {
  return (
    state.profile?.full_name ||
    state.profile?.email ||
    state.authUser?.email ||
    'Usuario'
  );
}

function getCurrentUserId() {
  return state.profile?.id || state.authUser?.id || null;
}

function isLockActive(lockRow) {
  if (!lockRow || !lockRow.locked_by) return false;
  const refTime = lockRow.last_activity_at || lockRow.locked_at;
  if (!refTime) return false;
  return Date.now() - new Date(refTime).getTime() < LOCK_TTL_MS;
}

function clearSkipTimer() {
  if (skipTimer) {
    clearTimeout(skipTimer);
    skipTimer = null;
  }
}

function getPackageAgeInfo(phones) {
  if (!phones || phones.length === 0) {
    return {
      days: null,
      label: 'Sin números',
      tier: 'none',
      cardClass: 'border-slate-200 bg-white',
      badgeClass: 'bg-slate-100 text-slate-700'
    };
  }

  const calledDates = phones
    .map((p) => (p.last_called_at ? new Date(p.last_called_at).getTime() : null))
    .filter((t) => t !== null);

  if (calledDates.length === 0) {
    return {
      days: Infinity,
      label: 'Sin llamados previos',
      tier: 'old',
      cardClass: 'border-rose-300 bg-rose-50/40',
      badgeClass: 'bg-rose-100 text-rose-800'
    };
  }

  const mostRecentCallMs = Math.max(...calledDates);
  const days = Math.floor((Date.now() - mostRecentCallMs) / (1000 * 60 * 60 * 24));

  if (days < 45) {
    return {
      days,
      label: `${days}d desde último llamado`,
      tier: 'fresh',
      cardClass: 'border-emerald-300 bg-emerald-50/40',
      badgeClass: 'bg-emerald-100 text-emerald-800'
    };
  }

  if (days <= 90) {
    return {
      days,
      label: `${days}d sin trabajar`,
      tier: 'mid',
      cardClass: 'border-amber-300 bg-amber-50/40',
      badgeClass: 'bg-amber-100 text-amber-900'
    };
  }

  return {
    days,
    label: `${days}d sin trabajar (+90d)`,
    tier: 'old',
    cardClass: 'border-rose-300 bg-rose-50/50',
    badgeClass: 'bg-rose-100 text-rose-800'
  };
}

function getPackageSortKeyMs(phones) {
  if (!phones || phones.length === 0) return Number.MAX_SAFE_INTEGER;
  const calledDates = phones
    .map((p) => (p.last_called_at ? new Date(p.last_called_at).getTime() : null))
    .filter((t) => t !== null);
  if (calledDates.length === 0) return 0;
  return Math.max(...calledDates);
}

// Asegura que todos los teléfonos activos tengan package_number y package_position de 10 en 10
export async function ensurePackagesAssigned() {
  if (!state.congregation?.id) return;

  const { data: allActive, error } = await supabase
    .from('terr_telephones')
    .select('id, package_number, package_position, last_called_at, created_at')
    .eq('congregation_id', state.congregation.id)
    .eq('status', 'active')
    .order('package_number', { ascending: true, nullsFirst: false })
    .order('package_position', { ascending: true, nullsFirst: false })
    .order('last_called_at', { ascending: true, nullsFirst: true })
    .order('created_at', { ascending: true });

  if (error || !allActive || allActive.length === 0) return;

  const unassigned = allActive.filter((p) => !p.package_number);
  if (unassigned.length === 0) return;

  const existingPkgNums = allActive
    .map((p) => p.package_number)
    .filter((n) => typeof n === 'number' && n > 0);
  const maxPkg = existingPkgNums.length > 0 ? Math.max(...existingPkgNums) : 0;

  let currentPkgNum = maxPkg > 0 ? maxPkg : 1;
  let currentCountInPkg =
    maxPkg > 0
      ? allActive.filter((p) => p.package_number === currentPkgNum).length
      : 0;

  const updates = [];
  for (const row of unassigned) {
    if (currentCountInPkg >= BATCH_SIZE) {
      currentPkgNum += 1;
      currentCountInPkg = 0;
    }
    currentCountInPkg += 1;
    updates.push(
      supabase
        .from('terr_telephones')
        .update({
          package_number: currentPkgNum,
          package_position: currentCountInPkg
        })
        .eq('id', row.id)
    );
  }

  if (updates.length > 0) {
    await Promise.all(updates);
  }
}

// Repone un hueco en pkgNumber tomando números desde el último paquete y compactando
async function refillPackageFromLast(pkgNumber) {
  if (!state.congregation?.id || !pkgNumber) return;

  const { data: activeRows, error } = await supabase
    .from('terr_telephones')
    .select('id, package_number, package_position, created_at')
    .eq('congregation_id', state.congregation.id)
    .eq('status', 'active')
    .not('package_number', 'is', null)
    .order('package_number', { ascending: true })
    .order('package_position', { ascending: true })
    .order('created_at', { ascending: true });

  if (error || !activeRows) return;

  const pkgNums = [...new Set(activeRows.map((r) => r.package_number))].sort((a, b) => a - b);
  if (pkgNums.length === 0) return;

  const lastPkgNum = pkgNums[pkgNums.length - 1];
  const targetRows = activeRows.filter((r) => r.package_number === pkgNumber);

  if (lastPkgNum > pkgNumber && targetRows.length < BATCH_SIZE) {
    const needed = BATCH_SIZE - targetRows.length;
    const lastPkgRows = activeRows.filter((r) => r.package_number === lastPkgNum);
    const donors = lastPkgRows.slice(0, needed);

    for (const donor of donors) {
      await supabase
        .from('terr_telephones')
        .update({
          package_number: pkgNumber,
          package_position: BATCH_SIZE
        })
        .eq('id', donor.id);
    }
  }

  const { data: refreshed } = await supabase
    .from('terr_telephones')
    .select('id, package_number, package_position, created_at')
    .eq('congregation_id', state.congregation.id)
    .eq('status', 'active')
    .not('package_number', 'is', null)
    .order('package_number', { ascending: true })
    .order('package_position', { ascending: true })
    .order('created_at', { ascending: true });

  if (!refreshed) return;

  const grouped = new Map();
  for (const r of refreshed) {
    if (!grouped.has(r.package_number)) grouped.set(r.package_number, []);
    grouped.get(r.package_number).push(r);
  }

  const posUpdates = [];
  for (const [, list] of grouped.entries()) {
    list.forEach((item, idx) => {
      const nextPos = idx + 1;
      if (item.package_position !== nextPos) {
        posUpdates.push(
          supabase
            .from('terr_telephones')
            .update({ package_position: nextPos })
            .eq('id', item.id)
        );
      }
    });
  }
  if (posUpdates.length > 0) {
    await Promise.all(posUpdates);
  }
}

// Agrega un número "No llamar" a un paquete de 10 DNC; al llegar a 10 inicia ventana 10-14 meses
async function assignTelephoneToDncBatch(telephoneId) {
  const congId = state.congregation.id;
  const now = new Date();
  const nowIso = now.toISOString();

  let { data: openBatches } = await supabase
    .from('terr_dnc_review_batches')
    .select('*')
    .eq('congregation_id', congId)
    .eq('status', 'collecting')
    .order('batch_number', { ascending: true })
    .limit(1);

  let batch = openBatches && openBatches[0] ? openBatches[0] : null;

  if (!batch) {
    const { data: allBatches } = await supabase
      .from('terr_dnc_review_batches')
      .select('batch_number')
      .eq('congregation_id', congId)
      .order('batch_number', { ascending: false })
      .limit(1);

    const nextBatchNumber = allBatches && allBatches[0] ? allBatches[0].batch_number + 1 : 1;
    const { data: created, error: createErr } = await supabase
      .from('terr_dnc_review_batches')
      .insert({
        congregation_id: congId,
        batch_number: nextBatchNumber,
        item_count: 0,
        status: 'collecting'
      })
      .select('*')
      .single();

    if (createErr || !created) return null;
    batch = created;
  }

  const nextCount = (batch.item_count || 0) + 1;
  const isNowFull = nextCount >= BATCH_SIZE;

  let completedAtIso = batch.completed_at;
  let windowStartIso = batch.review_window_start;
  let windowEndIso = batch.review_window_end;
  let nextStatus = batch.assigned_to ? 'assigned_review' : 'collecting';

  if (isNowFull && !batch.completed_at) {
    const start10m = new Date(now);
    start10m.setMonth(start10m.getMonth() + 10);

    const end14m = new Date(now);
    end14m.setMonth(end14m.getMonth() + 14);

    completedAtIso = nowIso;
    windowStartIso = start10m.toISOString();
    windowEndIso = end14m.toISOString();
    nextStatus = batch.assigned_to ? 'assigned_review' : 'waiting';
  }

  await supabase
    .from('terr_dnc_review_batches')
    .update({
      item_count: nextCount,
      status: nextStatus,
      completed_at: completedAtIso,
      review_window_start: windowStartIso,
      review_window_end: windowEndIso,
      updated_at: nowIso
    })
    .eq('id', batch.id);

  await supabase
    .from('terr_telephones')
    .update({
      status: 'do_not_call',
      package_number: null,
      package_position: null,
      dnc_batch_id: batch.id,
      dnc_marked_at: nowIso,
      dnc_marked_by: getCurrentUserId(),
      last_called_at: nowIso,
      last_called_by: getCurrentUserId(),
      last_result: 'do_not_call'
    })
    .eq('id', telephoneId);

  return batch.id;
}

async function acquirePackageLock(pkgNumber) {
  const congId = state.congregation?.id;
  const userId = getCurrentUserId();
  if (!congId || !pkgNumber || !userId) return { ok: true };

  const { data: existing } = await supabase
    .from('terr_phone_packages')
    .select('*')
    .eq('congregation_id', congId)
    .eq('package_number', pkgNumber)
    .maybeSingle();

  if (existing && isLockActive(existing) && existing.locked_by !== userId) {
    return {
      ok: false,
      ownerName: existing.locked_by_name || 'otro usuario'
    };
  }

  const nowIso = new Date().toISOString();
  const payload = {
    congregation_id: congId,
    package_number: pkgNumber,
    locked_by: userId,
    locked_by_name: getCurrentUserName(),
    locked_at: existing?.locked_by === userId && existing?.locked_at ? existing.locked_at : nowIso,
    last_activity_at: nowIso,
    updated_at: nowIso
  };

  if (existing) {
    await supabase.from('terr_phone_packages').update(payload).eq('id', existing.id);
  } else {
    await supabase.from('terr_phone_packages').insert(payload);
  }

  return { ok: true };
}

export async function releasePackageLock(pkgNumber = selectedPackageNumber) {
  const congId = state.congregation?.id;
  const userId = getCurrentUserId();
  if (!congId || !pkgNumber || !userId) return;

  await supabase
    .from('terr_phone_packages')
    .update({
      locked_by: null,
      locked_by_name: null,
      locked_at: null,
      last_activity_at: null,
      updated_at: new Date().toISOString()
    })
    .eq('congregation_id', congId)
    .eq('package_number', pkgNumber)
    .eq('locked_by', userId);
}

async function loadAssignedDncBatchesForUser() {
  const userId = getCurrentUserId();
  if (!state.congregation?.id || !userId) {
    assignedDncBatches = [];
    return;
  }

  const { data: batches } = await supabase
    .from('terr_dnc_review_batches')
    .select('*')
    .eq('congregation_id', state.congregation.id)
    .eq('assigned_to', userId)
    .neq('status', 'completed')
    .order('batch_number', { ascending: true });

  assignedDncBatches = batches || [];
}

export async function loadTelephonesBatch() {
  if (!state.congregation?.id) return;

  await ensurePackagesAssigned();

  let countQuery = supabase
    .from('terr_telephones')
    .select('id', { count: 'exact', head: true })
    .eq('congregation_id', state.congregation.id)
    .eq('status', 'active');

  if (selectedSubId !== 'ALL') {
    countQuery = countQuery.eq('subterritory_id', selectedSubId);
  }

  const { count } = await countQuery;
  totalActivePool = count || 0;

  let phonesQuery = supabase
    .from('terr_telephones')
    .select('*, terr_subterritories(code)')
    .eq('congregation_id', state.congregation.id)
    .eq('status', 'active')
    .not('package_number', 'is', null)
    .order('package_number', { ascending: true })
    .order('package_position', { ascending: true });

  if (selectedSubId !== 'ALL') {
    phonesQuery = phonesQuery.eq('subterritory_id', selectedSubId);
  }

  const { data: phonesData, error } = await phonesQuery;
  if (error) {
    showToast('Error al cargar paquetes telefónicos: ' + error.message, 'error');
    activePackages = [];
    return;
  }

  const { data: locksData } = await supabase
    .from('terr_phone_packages')
    .select('*')
    .eq('congregation_id', state.congregation.id);

  packageLocksMap = new Map((locksData || []).map((l) => [l.package_number, l]));

  const grouped = new Map();
  for (const p of phonesData || []) {
    if (!grouped.has(p.package_number)) grouped.set(p.package_number, []);
    grouped.get(p.package_number).push(p);
  }

  const pkgs = [];
  for (const [pkgNum, list] of grouped.entries()) {
    const age = getPackageAgeInfo(list);
    const lock = packageLocksMap.get(pkgNum) || null;
    const lockedByOther = isLockActive(lock) && lock.locked_by !== getCurrentUserId();
    const subCodes = [
      ...new Set(list.map((x) => x.terr_subterritories?.code).filter(Boolean))
    ];

    pkgs.push({
      packageNumber: pkgNum,
      phones: list,
      count: list.length,
      age,
      sortKeyMs: getPackageSortKeyMs(list),
      lock,
      lockedByOther,
      subCodes
    });
  }

  pkgs.sort((a, b) => a.sortKeyMs - b.sortKeyMs || a.packageNumber - b.packageNumber);
  activePackages = pkgs.slice(0, TOP_PACKAGES_LIMIT);
  state.telephones = activePackages;

  await loadAssignedDncBatchesForUser();

  if (selectedPackageNumber !== null) {
    const found = activePackages.find((p) => p.packageNumber === selectedPackageNumber);
    allPackagePhones = found ? found.phones : [];
    refreshPackageQueue();
  }
}

function refreshPackageQueue() {
  clearSkipTimer();
  const now = Date.now();

  currentPackagePhones = allPackagePhones.filter((p) => {
    const isSkipped = p.skipped_until && new Date(p.skipped_until).getTime() > now;
    const alreadyHandled = handledInSessionIds.has(p.id);
    return !isSkipped && !alreadyHandled;
  });

  const futureSkips = allPackagePhones
    .filter((p) => p.skipped_until && new Date(p.skipped_until).getTime() > now)
    .map((p) => new Date(p.skipped_until).getTime());

  if (futureSkips.length > 0 && selectedPackageNumber !== null && lastRenderedContainer) {
    const nextWake = Math.min(...futureSkips);
    const delayMs = Math.max(500, nextWake - now + 200);
    skipTimer = setTimeout(async () => {
      if (selectedPackageNumber !== null && lastRenderedContainer) {
        await loadTelephonesBatch();
        renderTelefonosView(lastRenderedContainer);
      }
    }, delayMs);
  }
}

export function renderTelefonosView(container) {
  lastRenderedContainer = container;

  if (selectedDncBatchId) {
    renderAssignedDncBatchView(container);
    return;
  }

  if (selectedPackageNumber !== null) {
    renderSinglePackageView(container);
    return;
  }

  clearSkipTimer();
  const adminMode = isAdmin();

  container.innerHTML = `
    <div class="space-y-4 pb-24">
      ${assignedDncBatches.length > 0 ? renderAssignedDncBannerHtml() : ''}

      <div class="bg-white p-4 rounded-2xl shadow-sm border border-slate-200 space-y-3">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h2 class="text-base font-extrabold text-slate-900">📞 Paquetes Telefónicos</h2>
            <p class="text-xs text-slate-500">
              Top <b>${TOP_PACKAGES_LIMIT} paquetes</b> de ${BATCH_SIZE} números por antigüedad · Activos: <b>${totalActivePool}</b>
            </p>
          </div>
          <div class="flex items-center gap-1.5">
            <button id="btn-reload-tel-batch"
              class="bg-blue-900 hover:bg-blue-800 text-white font-bold px-3 py-2 rounded-xl text-xs shadow-xs">
              🔄 Actualizar
            </button>
            ${
              adminMode
                ? `<button id="btn-toggle-tel-import"
                    class="bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold px-3 py-2 rounded-xl text-xs">
                    ➕ Cargar
                  </button>`
                : ''
            }
          </div>
        </div>

        <select id="tel-sub-filter"
          class="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-bold bg-white">
          <option value="ALL" ${selectedSubId === 'ALL' ? 'selected' : ''}>Todos los territorios</option>
          ${(state.subterritories || [])
            .map(
              (s) =>
                `<option value="${s.id}" ${selectedSubId === s.id ? 'selected' : ''}>Territorio ${escapeHtml(
                  s.code
                )}</option>`
            )
            .join('')}
        </select>

        <div class="flex flex-wrap gap-2 text-[11px] font-bold pt-1">
          <span class="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">&gt; 90 días / Sin llamar</span>
          <span class="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900">45–90 días</span>
          <span class="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">&lt; 45 días</span>
        </div>
      </div>

      ${adminMode && showImportBox ? renderImportTelephonesHtml() : ''}

      ${
        activePackages.length === 0
          ? `<div class="bg-white p-8 rounded-2xl border border-slate-200 text-center space-y-2">
              <div class="text-3xl">📭</div>
              <p class="font-extrabold text-slate-800 text-sm">No hay paquetes activos disponibles</p>
              <p class="text-xs text-slate-500">Cargá números telefónicos para armar paquetes de 10.</p>
            </div>`
          : `<div class="space-y-3">
              ${activePackages
                .map(
                  (pkg, idx) => `
                <div class="p-4 rounded-2xl shadow-sm border ${pkg.age.cardClass} flex items-center justify-between gap-3">
                  <div class="space-y-1">
                    <div class="flex items-center gap-2 flex-wrap">
                      <span class="bg-blue-950 text-white text-xs font-black px-2.5 py-0.5 rounded-lg">
                        Paquete #${pkg.packageNumber}
                      </span>
                      <span class="text-[11px] font-bold text-slate-500">Top #${idx + 1}</span>
                      <span class="text-[11px] font-extrabold px-2 py-0.5 rounded-full ${pkg.age.badgeClass}">
                        ${escapeHtml(pkg.age.label)}
                      </span>
                    </div>
                    <div class="text-xs text-slate-700 font-semibold flex items-center gap-2 flex-wrap">
                      <span>${pkg.count} de ${BATCH_SIZE} números</span>
                      ${
                        pkg.subCodes.length > 0
                          ? `<span>· Terr. ${escapeHtml(pkg.subCodes.join(', '))}</span>`
                          : ''
                      }
                    </div>
                    ${
                      pkg.lockedByOther
                        ? `<div class="text-xs font-extrabold text-rose-700">
                            🔒 En uso por ${escapeHtml(pkg.lock?.locked_by_name || 'otro usuario')}
                          </div>`
                        : ''
                    }
                  </div>

                  <button data-pkg="${pkg.packageNumber}"
                    class="open-pkg-btn shrink-0 px-4 py-2.5 rounded-xl text-xs font-extrabold shadow-xs transition ${
                      pkg.lockedByOther
                        ? 'bg-slate-200 text-slate-500 cursor-not-allowed'
                        : 'bg-blue-900 hover:bg-blue-800 text-white active:scale-95'
                    }">
                    ${pkg.lockedByOther ? 'Ocupado' : 'Abrir →'}
                  </button>
                </div>
              `
                )
                .join('')}
            </div>`
      }
    </div>
  `;

  document.getElementById('btn-reload-tel-batch').onclick = async () => {
    await loadTelephonesBatch();
    renderTelefonosView(container);
    showToast('Paquetes actualizados', 'info');
  };

  document.getElementById('tel-sub-filter').onchange = async (e) => {
    selectedSubId = e.target.value;
    await loadTelephonesBatch();
    renderTelefonosView(container);
  };

  const toggleImportBtn = document.getElementById('btn-toggle-tel-import');
  if (toggleImportBtn) {
    toggleImportBtn.onclick = () => {
      showImportBox = !showImportBox;
      renderTelefonosView(container);
    };
  }

  document.querySelectorAll('.open-assigned-dnc-btn').forEach((btn) => {
    btn.onclick = () => {
      selectedDncBatchId = btn.getAttribute('data-dnc-id');
      renderAssignedDncBatchView(container);
    };
  });

  document.querySelectorAll('.open-pkg-btn').forEach((btn) => {
    btn.onclick = async () => {
      const pkgNum = Number(btn.getAttribute('data-pkg'));
      const pkg = activePackages.find((p) => p.packageNumber === pkgNum);
      if (!pkg) return;

      if (pkg.lockedByOther) {
        showToast(
          `El Paquete #${pkgNum} está siendo trabajado por ${pkg.lock?.locked_by_name || 'otro usuario'}`,
          'warning'
        );
        return;
      }

      const lockRes = await acquirePackageLock(pkgNum);
      if (!lockRes.ok) {
        showToast(`Paquete en uso por ${lockRes.ownerName}`, 'warning');
        await loadTelephonesBatch();
        renderTelefonosView(container);
        return;
      }

      handledInSessionIds.clear();
      selectedPackageNumber = pkgNum;
      await loadTelephonesBatch();
      renderTelefonosView(container);
    };
  });

  if (adminMode && showImportBox) {
    bindImportTelephonesEvents(container);
  }
}

function renderAssignedDncBannerHtml() {
  return `
    <div class="bg-amber-50 border-2 border-amber-400 p-4 rounded-2xl shadow-sm space-y-2.5">
      <div class="text-xs font-black text-amber-950 uppercase tracking-wide">
        📋 Revisión de "No llamar" asignada a vos
      </div>
      <p class="text-xs text-amber-900">
        Tenés ${assignedDncBatches.length} lote(s) asignado(s) para verificar si siguen siendo "No llamar" o se rectifican a activos:
      </p>
      <div class="space-y-2 pt-1">
        ${assignedDncBatches
          .map(
            (b) => `
            <div class="bg-white p-3 rounded-xl border border-amber-200 flex items-center justify-between gap-2">
              <div class="text-xs">
                <div class="font-extrabold text-slate-900">Lote DNC #${b.batch_number}</div>
                <div class="text-[11px] text-slate-600">${b.item_count || 0} número(s) en el lote</div>
              </div>
              <button type="button" data-dnc-id="${b.id}"
                class="open-assigned-dnc-btn bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold px-3.5 py-2 rounded-xl text-xs shrink-0">
                Revisar lote →
              </button>
            </div>
          `
          )
          .join('')}
      </div>
    </div>
  `;
}

async function renderAssignedDncBatchView(container) {
  const batch = assignedDncBatches.find((b) => b.id === selectedDncBatchId);
  if (!batch) {
    selectedDncBatchId = null;
    await loadTelephonesBatch();
    renderTelefonosView(container);
    return;
  }

  const { data: phones } = await supabase
    .from('terr_telephones')
    .select('*, terr_subterritories(code)')
    .eq('congregation_id', state.congregation.id)
    .eq('dnc_batch_id', batch.id)
    .order('created_at', { ascending: true });

  dncBatchPhones = phones || [];

  container.innerHTML = `
    <div class="space-y-4 pb-24">
      <button id="btn-back-from-dnc"
        class="w-full bg-slate-800 hover:bg-slate-700 text-white font-extrabold py-3 px-4 rounded-2xl text-sm">
        ← Volver a paquetes telefónicos
      </button>

      <div class="bg-rose-950 text-white p-4 rounded-2xl shadow-md">
        <h2 class="text-lg font-extrabold">Revisión asignada · Lote DNC #${batch.batch_number}</h2>
        <p class="text-xs text-rose-200">
          ${dncBatchPhones.length} número(s) · Ratificá si sigue siendo "No llamar" o rectificá para volver a activo
        </p>
      </div>

      <div class="space-y-2.5">
        ${dncBatchPhones
          .map((p) => {
            const isStillDnc = p.status === 'do_not_call';
            return `
              <div class="bg-white p-4 rounded-2xl border border-slate-200 space-y-2">
                <div class="flex items-center justify-between">
                  <div class="font-black text-slate-900 text-base">${escapeHtml(p.phone_number)}</div>
                  <span class="text-xs font-bold px-2 py-0.5 rounded ${
                    isStillDnc ? 'bg-rose-100 text-rose-800' : 'bg-emerald-100 text-emerald-800'
                  }">
                    ${isStillDnc ? 'No llamar' : 'Rectificado (Activo)'}
                  </span>
                </div>
                ${p.holder_name ? `<div class="text-xs text-slate-600">${escapeHtml(p.holder_name)}</div>` : ''}
                ${
                  isStillDnc
                    ? `<div class="grid grid-cols-2 gap-2 pt-2">
                        <button data-dnc-tel="${p.id}" data-dnc-action="ratified"
                          class="dnc-review-btn py-2 px-3 rounded-xl bg-amber-100 hover:bg-amber-200 text-amber-950 font-extrabold text-xs">
                          ✓ Ratificar No llamar
                        </button>
                        <button data-dnc-tel="${p.id}" data-dnc-action="rectified"
                          class="dnc-review-btn py-2 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs">
                          ↩ Rectificar (Activar)
                        </button>
                      </div>`
                    : ''
                }
              </div>
            `;
          })
          .join('')}
      </div>
    </div>
  `;

  document.getElementById('btn-back-from-dnc').onclick = async () => {
    selectedDncBatchId = null;
    await loadTelephonesBatch();
    renderTelefonosView(container);
  };

  document.querySelectorAll('.dnc-review-btn').forEach((btn) => {
    btn.onclick = async () => {
      const telId = btn.getAttribute('data-dnc-tel');
      const reviewAction = btn.getAttribute('data-dnc-action');
      const nowIso = new Date().toISOString();
      const userId = getCurrentUserId();

      if (reviewAction === 'ratified') {
        await supabase
          .from('terr_telephones')
          .update({
            last_ratified_at: nowIso,
            last_called_at: nowIso,
            last_called_by: userId
          })
          .eq('id', telId);
        showToast('Número ratificado como No llamar', 'success');
      } else if (reviewAction === 'rectified') {
        await supabase
          .from('terr_telephones')
          .update({
            status: 'active',
            dnc_batch_id: null,
            package_number: null,
            package_position: null,
            last_called_at: nowIso,
            last_called_by: userId,
            last_result: 'rectified'
          })
          .eq('id', telId);
        await ensurePackagesAssigned();
        showToast('Número rectificado y devuelto a paquetes activos', 'success');
      }

      await supabase.from('terr_telephone_logs').insert({
        congregation_id: state.congregation.id,
        telephone_id: telId,
        user_id: userId,
        action: reviewAction,
        package_number: null,
        dnc_batch_id: batch.id
      });

      const { data: remainingDnc } = await supabase
        .from('terr_telephones')
        .select('id')
        .eq('dnc_batch_id', batch.id)
        .eq('status', 'do_not_call');

      if (!remainingDnc || remainingDnc.length === 0) {
        await supabase
          .from('terr_dnc_review_batches')
          .update({ status: 'completed', updated_at: nowIso })
          .eq('id', batch.id);
      }

      await loadAssignedDncBatchesForUser();
      renderAssignedDncBatchView(container);
    };
  });
}

function renderSinglePackageView(container) {
  refreshPackageQueue();
  const currentPhone = currentPackagePhones[0] || null;
  const now = Date.now();
  const skippedCount = allPackagePhones.filter(
    (p) => p.skipped_until && new Date(p.skipped_until).getTime() > now
  ).length;

  container.innerHTML = `
    <div class="space-y-4 pb-24">
      <button id="btn-back-packages"
        class="w-full bg-slate-800 hover:bg-slate-700 text-white font-extrabold py-3 px-4 rounded-2xl text-sm flex items-center justify-center gap-2 shadow-sm">
        <span>←</span>
        <span>Volver a paquetes (liberar paquete)</span>
      </button>

      <div class="bg-blue-950 text-white p-4 rounded-2xl shadow-md flex items-center justify-between gap-2">
        <div>
          <h2 class="text-lg font-extrabold">Paquete #${selectedPackageNumber}</h2>
          <p class="text-xs text-blue-200">
            ${currentPackagePhones.length} pendiente(s) · ${allPackagePhones.length}/${BATCH_SIZE} en paquete${
              skippedCount > 0 ? ` · ${skippedCount} saltado(s)` : ''
            }
          </p>
        </div>
        <button id="btn-refresh-pkg"
          class="bg-blue-800 hover:bg-blue-700 p-2.5 rounded-xl text-xs font-bold">
          🔄
        </button>
      </div>

      ${
        !currentPhone
          ? `<div class="bg-emerald-50 border border-emerald-200 p-8 rounded-2xl text-center space-y-3">
              <div class="text-3xl">✅</div>
              <h3 class="font-extrabold text-emerald-900 text-base">Paquete #${selectedPackageNumber} trabajado</h3>
              <p class="text-xs text-emerald-700">
                ${
                  skippedCount > 0
                    ? `Hay ${skippedCount} número(s) saltado(s) que volverán en 15 minutos.`
                    : 'Ya registraste los números pendientes de este paquete.'
                }
              </p>
              ${
                handledInSessionIds.size > 0
                  ? `<button id="btn-restart-pkg-cycle"
                      class="mt-2 bg-emerald-700 hover:bg-emerald-600 text-white font-extrabold px-4 py-2.5 rounded-xl text-xs">
                      🔁 Volver a recorrer el paquete
                    </button>`
                  : ''
              }
            </div>`
          : `<div class="bg-white p-5 rounded-3xl shadow-md border border-slate-200 space-y-5">
              <div class="text-center space-y-2">
                <div class="flex items-center justify-center gap-2">
                  <span class="text-xs font-extrabold uppercase tracking-wider text-blue-900">
                    Próximo número sugerido
                  </span>
                  ${
                    currentPhone.terr_subterritories?.code
                      ? `<span class="bg-slate-100 text-slate-700 text-[11px] font-bold px-2 py-0.5 rounded">
                          Terr. ${escapeHtml(currentPhone.terr_subterritories.code)}
                        </span>`
                      : ''
                  }
                </div>
                <div class="text-3xl font-black text-slate-900 tracking-wide">
                  ${escapeHtml(currentPhone.phone_number)}
                </div>
                ${
                  currentPhone.holder_name || currentPhone.address_ref
                    ? `<div class="text-xs text-slate-600">
                        ${escapeHtml(currentPhone.holder_name || '')}
                        ${currentPhone.holder_name && currentPhone.address_ref ? ' · ' : ''}
                        ${escapeHtml(currentPhone.address_ref || '')}
                      </div>`
                    : ''
                }
                <div>
                  <span class="inline-block text-xs font-semibold px-3 py-1 rounded-full ${
                    !currentPhone.last_called_at
                      ? 'bg-rose-100 text-rose-800'
                      : 'bg-slate-100 text-slate-600'
                  }">
                    ${formatRelativeDate(currentPhone.last_called_at)}
                  </span>
                </div>
              </div>

              <div class="grid grid-cols-2 gap-2.5">
                <button data-tel-id="${currentPhone.id}" data-tel-action="answered"
                  class="pkg-action-btn min-h-[54px] bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold rounded-2xl text-sm">
                  ✅ Atendió
                </button>
                <button data-tel-id="${currentPhone.id}" data-tel-action="no_answer"
                  class="pkg-action-btn min-h-[54px] bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold rounded-2xl text-sm">
                  🔔 No atendió
                </button>
              </div>

              <div class="grid grid-cols-3 gap-2">
                <button data-tel-id="${currentPhone.id}" data-tel-action="skipped"
                  class="pkg-action-btn min-h-[48px] bg-slate-200 hover:bg-slate-300 text-slate-800 font-bold rounded-xl text-xs">
                  ⏭️ Saltear
                </button>
                <button data-tel-id="${currentPhone.id}" data-tel-action="do_not_call"
                  class="pkg-action-btn min-h-[48px] bg-rose-100 hover:bg-rose-200 text-rose-800 font-bold rounded-xl text-xs border border-rose-200">
                  🚫 No llamar
                </button>
                <button data-tel-id="${currentPhone.id}" data-tel-action="invalid"
                  class="pkg-action-btn min-h-[48px] bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs border border-slate-200">
                  ❓ Inválido
                </button>
              </div>
            </div>`
      }

      <div class="bg-white p-4 rounded-2xl shadow-sm border border-slate-200 space-y-2">
        <div class="text-xs font-extrabold text-slate-700">Números en el Paquete #${selectedPackageNumber}</div>
        <div class="divide-y divide-slate-100">
          ${allPackagePhones
            .map((p, i) => {
              const isCurrent = currentPhone && p.id === currentPhone.id;
              const isDone = handledInSessionIds.has(p.id);
              return `
                <div class="py-2 px-2 rounded-lg flex items-center justify-between text-xs ${
                  isCurrent ? 'bg-blue-50' : isDone ? 'opacity-60' : ''
                }">
                  <div>
                    <span class="font-bold text-slate-400 mr-1.5">#${i + 1}</span>
                    <span class="font-extrabold text-slate-900">${escapeHtml(p.phone_number)}</span>
                    ${isDone ? `<span class="ml-1.5 text-[10px] font-bold text-emerald-700">✓ Registrado</span>` : ''}
                    ${p.holder_name ? `<span class="text-slate-500 ml-1">(${escapeHtml(p.holder_name)})</span>` : ''}
                  </div>
                  <span class="text-[11px] text-slate-500">${formatRelativeDate(p.last_called_at)}</span>
                </div>
              `;
            })
            .join('')}
        </div>
      </div>
    </div>
  `;

  document.getElementById('btn-back-packages').onclick = async () => {
    clearSkipTimer();
    await releasePackageLock(selectedPackageNumber);
    selectedPackageNumber = null;
    handledInSessionIds.clear();
    await loadTelephonesBatch();
    renderTelefonosView(container);
  };

  document.getElementById('btn-refresh-pkg').onclick = async () => {
    await acquirePackageLock(selectedPackageNumber);
    await loadTelephonesBatch();
    renderTelefonosView(container);
  };

  const restartBtn = document.getElementById('btn-restart-pkg-cycle');
  if (restartBtn) {
    restartBtn.onclick = () => {
      handledInSessionIds.clear();
      refreshPackageQueue();
      renderTelefonosView(container);
    };
  }

  document.querySelectorAll('.pkg-action-btn').forEach((btn) => {
    btn.onclick = async () => {
      const telId = btn.getAttribute('data-tel-id');
      const action = btn.getAttribute('data-tel-action');
      await handlePackageTelephoneAction(telId, action, container);
    };
  });
}

async function handlePackageTelephoneAction(telId, action, container) {
  const pkgNum = selectedPackageNumber;
  const nowIso = new Date().toISOString();
  const userId = getCurrentUserId();

  await acquirePackageLock(pkgNum);

  let logDncBatchId = null;

  if (action === 'answered' || action === 'no_answer') {
    const { error } = await supabase
      .from('terr_telephones')
      .update({
        last_called_at: nowIso,
        last_called_by: userId,
        last_result: action,
        skipped_until: null
      })
      .eq('id', telId);

    if (error) {
      showToast('Error al registrar llamada: ' + error.message, 'error');
      return;
    }
    handledInSessionIds.add(telId);
  } else if (action === 'skipped') {
    const { error } = await supabase
      .from('terr_telephones')
      .update({
        skipped_until: new Date(Date.now() + SKIP_DURATION_MS).toISOString()
      })
      .eq('id', telId);

    if (error) {
      showToast('Error al saltear número: ' + error.message, 'error');
      return;
    }
  } else if (action === 'do_not_call') {
    logDncBatchId = await assignTelephoneToDncBatch(telId);
    handledInSessionIds.delete(telId);
    await refillPackageFromLast(pkgNum);
  } else if (action === 'invalid') {
    const { error } = await supabase
      .from('terr_telephones')
      .update({
        status: 'invalid',
        package_number: null,
        package_position: null,
        last_called_at: nowIso,
        last_called_by: userId,
        last_result: 'invalid'
      })
      .eq('id', telId);

    if (error) {
      showToast('Error al marcar inválido: ' + error.message, 'error');
      return;
    }
    handledInSessionIds.delete(telId);
    await refillPackageFromLast(pkgNum);
  }

  await supabase.from('terr_telephone_logs').insert({
    congregation_id: state.congregation.id,
    telephone_id: telId,
    user_id: userId,
    action,
    package_number: pkgNum,
    dnc_batch_id: logDncBatchId
  });

  const msgs = {
    answered: 'Registrado: Atendió · Pasando al siguiente',
    no_answer: 'Registrado: No atendió · Pasando al siguiente',
    skipped: 'Saltado por 15 minutos',
    do_not_call: 'Movido a paquete de No llamar',
    invalid: 'Marcado inválido y quitado del paquete'
  };
  showToast(msgs[action] || 'Guardado', 'success');

  await loadTelephonesBatch();
  renderTelefonosView(container);
}

function renderImportTelephonesHtml() {
  return `
    <div class="bg-white p-4 rounded-2xl shadow-sm border border-amber-300 space-y-3">
      <div class="flex items-center justify-between">
        <h3 class="text-sm font-extrabold text-slate-900">📥 Cargar Números Telefónicos</h3>
        <button id="close-tel-import" class="text-slate-400 hover:text-slate-700 font-bold">✕</button>
      </div>
      <p class="text-[11px] text-slate-500">
        Pegá uno por línea con formato: <b>Teléfono | Nombre (opcional) | Dirección (opcional)</b>
      </p>
      <select id="tel-import-sub"
        class="w-full px-3 py-2 rounded-xl border border-slate-300 text-xs font-bold bg-white">
        <option value="">-- Sin territorio específico --</option>
        ${(state.subterritories || [])
          .map((s) => `<option value="${s.id}">Territorio ${escapeHtml(s.code)}</option>`)
          .join('')}
      </select>
      <textarea id="tel-import-raw" rows="4"
        placeholder="2235123456 | Juan Pérez | Av. Colón 2410&#10;2234987654"
        class="w-full p-2.5 rounded-xl border border-slate-300 text-xs font-mono"></textarea>
      <button id="btn-save-tel-import"
        class="w-full bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold py-2.5 rounded-xl text-xs shadow">
        Guardar Números
      </button>
    </div>
  `;
}

function bindImportTelephonesEvents(container) {
  document.getElementById('close-tel-import').onclick = () => {
    showImportBox = false;
    renderTelefonosView(container);
  };

  document.getElementById('btn-save-tel-import').onclick = async () => {
    const raw = document.getElementById('tel-import-raw').value;
    const subId = document.getElementById('tel-import-sub').value || null;

    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (lines.length === 0) {
      showToast('Ingresá al menos un número de teléfono', 'error');
      return;
    }

    const rows = lines
      .map((line) => {
        const sep = line.includes('\t') ? '\t' : line.includes('|') ? '|' : ';';
        const parts = line.split(sep).map((p) => p.trim());
        return {
          congregation_id: state.congregation.id,
          subterritory_id: subId,
          phone_number: parts[0] || '',
          holder_name: parts[1] || null,
          address_ref: parts[2] || null,
          status: 'active'
        };
      })
      .filter((r) => r.phone_number.length >= 6);

    if (rows.length === 0) {
      showToast('No se detectaron números válidos', 'error');
      return;
    }

    const { error } = await supabase.from('terr_telephones').insert(rows);
    if (error) {
      showToast('Error al guardar números: ' + error.message, 'error');
      return;
    }

    showToast(`${rows.length} números cargados y asignados a paquetes`, 'success');
    showImportBox = false;
    await loadTelephonesBatch();
    renderTelefonosView(container);
  };
}
```[cite: 4]

---

### 2. `revision-anual.js` completo (con botón individual por número, roles permitidos y asignación inmediata a paquete)

```javascript
import { supabase } from './supabase.js';
import { state, canManageAnnualReviews } from './state.js';
import { showToast, getDistanceMeters, escapeHtml, fetchAllRows, formatRelativeDate } from './ui-helpers.js';
import { ensurePackagesAssigned } from './telefonos.js';

const CLUSTER_MAX_DIAMETER_M = 400; // Diámetro máximo de 400 m (radio <= 200 m)
const DAYS_10_MONTHS = 300;
const DAYS_12_MONTHS = 365;
const DAYS_14_MONTHS = 425;
const DNC_BATCH_SIZE = 10;
const DNC_REENABLE_ROLES = ['editor_territorios', 'admin_congregacion', 'super_admin'];

let activeSubFilter = 'alerts'; // 'alerts' | 'clusters' | 'all_restricted' | 'dnc_batches'
let statusTypeFilter = 'ALL'; // 'ALL' | 'do_not_visit' | 'does_not_exist'
let searchFilter = '';
let dncBatchesList = [];
let dncPhonesByBatchId = new Map();
let conductorUsersList = [];

function canReenableDncPhone() {
  const role = state.profile?.role;
  const status = state.profile?.status;
  return status === 'approved' && DNC_REENABLE_ROLES.includes(role);
}

function getElapsedDays(isoDate) {
  if (!isoDate) return 999;
  const ms = Date.now() - new Date(isoDate).getTime();
  return Math.max(0, Math.floor(ms / (1000 * 60 * 60 * 24)));
}

function getAlertLevel(days) {
  if (days >= DAYS_12_MONTHS) return 'red';     // >= 12 meses (crítico 12-14m+)
  if (days >= DAYS_10_MONTHS) return 'yellow';  // 10-12 meses (aviso preventivo)
  return 'normal';
}

function getDncBatchStateInfo(batch) {
  const count = batch.item_count || 0;
  const isFull = count >= DNC_BATCH_SIZE;
  const nowMs = Date.now();
  const startMs = batch.review_window_start ? new Date(batch.review_window_start).getTime() : null;
  const endMs = batch.review_window_end ? new Date(batch.review_window_end).getTime() : null;

  if (batch.status === 'completed') {
    return {
      code: 'completed',
      label: 'Revisión completada',
      badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200',
      cardClass: 'border-slate-200 bg-white',
      isWindowAlert: false
    };
  }

  if (!isFull) {
    return {
      code: 'collecting',
      label: 'Recolectando (< 10 números)',
      badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
      cardClass: 'border-slate-200 bg-white',
      isWindowAlert: false
    };
  }

  if (startMs && nowMs >= startMs) {
    const overdue = endMs && nowMs > endMs;
    return {
      code: overdue ? 'overdue_14m' : 'window_10_14m',
      label: overdue ? 'Ventana vencida (+14 meses)' : 'En ventana de 10 a 14 meses',
      badgeClass: overdue
        ? 'bg-rose-100 text-rose-800 border-rose-200'
        : 'bg-amber-100 text-amber-900 border-amber-200',
      cardClass: overdue ? 'border-rose-300 bg-rose-50/40' : 'border-amber-300 bg-amber-50/40',
      isWindowAlert: true
    };
  }

  return {
    code: 'waiting_10m',
    label: 'En espera de cumplir 10 meses',
    badgeClass: 'bg-blue-50 text-blue-900 border-blue-200',
    cardClass: 'border-slate-200 bg-white',
    isWindowAlert: false
  };
}

export async function loadAnnualReviewData() {
  if (!state.congregation?.id || !canManageAnnualReviews()) {
    state.reviewItems = [];
    state.reviewAlertsCount = { yellow: 0, red: 0, dnc: 0 };
    dncBatchesList = [];
    dncPhonesByBatchId = new Map();
    conductorUsersList = [];
    return;
  }

  const [restrictedApts, dnvHousesRes, dncRes, dncPhonesRes, conductoresRes, hermanosRes] =
    await Promise.all([
      fetchAllRows(() =>
        supabase
          .from('terr_apartments')
          .select('id, building_id, label, status, status_changed_at, last_ratified_at, last_visited_at, notes')
          .eq('congregation_id', state.congregation.id)
          .in('status', ['do_not_visit', 'does_not_exist'])
          .order('id', { ascending: true })
      ),
      supabase
        .from('terr_do_not_visit_houses')
        .select('*')
        .eq('congregation_id', state.congregation.id),
      supabase
        .from('terr_dnc_review_batches')
        .select('*')
        .eq('congregation_id', state.congregation.id)
        .order('batch_number', { ascending: false }),
      supabase
        .from('terr_telephones')
        .select('id, phone_number, holder_name, dnc_batch_id, status')
        .eq('congregation_id', state.congregation.id)
        .not('dnc_batch_id', 'is', null)
        .order('created_at', { ascending: true }),
      supabase
        .from('perfiles')
        .select('id, full_name, email, role, status')
        .eq('congregacion_id', state.congregation.id)
        .eq('status', 'approved')
        .eq('role', 'conductor')
        .order('full_name', { ascending: true }),
      supabase
        .from('hermanos')
        .select('nombre, celular')
        .eq('congregacion_id', state.congregation.id)
    ]);

  const bldgMap = new Map((state.buildings || []).map((b) => [b.id, b]));
  const subMap = new Map((state.subterritories || []).map((s) => [s.id, s]));

  const items = [];

  for (const apt of restrictedApts || []) {
    const bldg = bldgMap.get(apt.building_id);
    const sub = bldg ? subMap.get(bldg.subterritory_id) : null;
    const refDate = apt.last_ratified_at || apt.status_changed_at || apt.last_visited_at;
    const elapsedDays = getElapsedDays(refDate);
    const alertLevel = getAlertLevel(elapsedDays);

    items.push({
      uid: `apt_${apt.id}`,
      entityType: 'apartment',
      id: apt.id,
      status: apt.status,
      subterritoryCode: sub?.code || 'S/A',
      address: bldg
        ? `${bldg.street} ${bldg.street_number} · Dpto. ${apt.label}`
        : `Edificio s/d · Dpto. ${apt.label}`,
      lat: bldg?.lat ?? null,
      lng: bldg?.lng ?? null,
      notes: apt.notes || '',
      refDate,
      elapsedDays,
      alertLevel
    });
  }

  const activeDnvHouses = (dnvHousesRes.data || []).filter((h) => h.status !== 'rectified');
  state.dnvHouses = activeDnvHouses;

  for (const h of activeDnvHouses) {
    const refDate = h.last_ratified_at || h.created_at;
    const elapsedDays = getElapsedDays(refDate);
    const alertLevel = getAlertLevel(elapsedDays);

    items.push({
      uid: `house_${h.id}`,
      entityType: 'house',
      id: h.id,
      status: 'do_not_visit',
      subterritoryCode: 'Casa',
      address: `${h.street} ${h.street_number} (Casa)`,
      lat: h.lat ?? null,
      lng: h.lng ?? null,
      notes: h.notes || '',
      refDate,
      elapsedDays,
      alertLevel
    });
  }

  items.sort((a, b) => b.elapsedDays - a.elapsedDays);
  state.reviewItems = items;

  dncBatchesList = dncRes.data || [];
  const dncWindowAlertsCount = dncBatchesList.filter(
    (b) => getDncBatchStateInfo(b).isWindowAlert
  ).length;

  const groupedPhones = new Map();
  for (const p of dncPhonesRes.data || []) {
    if (!p.dnc_batch_id) continue;
    if (!groupedPhones.has(p.dnc_batch_id)) groupedPhones.set(p.dnc_batch_id, []);
    groupedPhones.get(p.dnc_batch_id).push(p);
  }
  dncPhonesByBatchId = groupedPhones;

  const hermanosPhoneMap = new Map(
    (hermanosRes.data || []).map((h) => [(h.nombre || '').trim().toLowerCase(), h.celular || ''])
  );

  conductorUsersList = (conductoresRes.data || []).map((u) => {
    const cleanName = (u.full_name || u.email || 'Conductor').trim();
    const rawPhone = hermanosPhoneMap.get(cleanName.toLowerCase()) || '';
    const hasPhone = rawPhone && !rawPhone.toLowerCase().includes('sin tel');
    return {
      id: u.id,
      displayName: hasPhone ? `${cleanName} (${rawPhone})` : cleanName,
      plainName: cleanName
    };
  });

  state.reviewAlertsCount = {
    yellow: items.filter((i) => i.alertLevel === 'yellow').length,
    red: items.filter((i) => i.alertLevel === 'red').length,
    dnc: dncWindowAlertsCount
  };
}

function buildDiameter400Clusters(items) {
  const withCoords = items.filter((i) => i.lat != null && i.lng != null);
  const withoutCoords = items.filter((i) => i.lat == null || i.lng == null);
  const visited = new Set();
  const clusters = [];

  for (const seed of withCoords) {
    if (visited.has(seed.uid)) continue;
    const group = [seed];
    visited.add(seed.uid);

    for (const cand of withCoords) {
      if (visited.has(cand.uid)) continue;
      const fitsDiameter = group.every(
        (member) => getDistanceMeters(member.lat, member.lng, cand.lat, cand.lng) <= CLUSTER_MAX_DIAMETER_M
      );
      if (fitsDiameter) {
        group.push(cand);
        visited.add(cand.uid);
      }
    }

    const centerLat = group.reduce((s, x) => s + Number(x.lat), 0) / group.length;
    const centerLng = group.reduce((s, x) => s + Number(x.lng), 0) / group.length;
    const hasRed = group.some((x) => x.alertLevel === 'red');
    const maxDays = Math.max(...group.map((x) => x.elapsedDays));

    clusters.push({
      id: `cluster_${clusters.length + 1}`,
      index: clusters.length + 1,
      items: group,
      centerLat,
      centerLng,
      hasRed,
      maxDays
    });
  }

  if (withoutCoords.length > 0) {
    clusters.push({
      id: 'cluster_unlocated',
      index: clusters.length + 1,
      items: withoutCoords,
      centerLat: null,
      centerLng: null,
      hasRed: withoutCoords.some((x) => x.alertLevel === 'red'),
      maxDays: Math.max(...withoutCoords.map((x) => x.elapsedDays))
    });
  }

  return clusters;
}

export async function handleRatifyItem(item) {
  const nowIso = new Date().toISOString();

  if (item.entityType === 'apartment') {
    const { error } = await supabase
      .from('terr_apartments')
      .update({
        last_ratified_at: nowIso,
        last_ratified_by: state.profile.id
      })
      .eq('id', item.id);

    if (error) {
      showToast('Error al ratificar: ' + error.message, 'error');
      return false;
    }

    await supabase.from('terr_apartment_logs').insert({
      congregation_id: state.congregation.id,
      apartment_id: item.id,
      user_id: state.profile.id,
      action: 'ratified_12m'
    });
  } else {
    const { error } = await supabase
      .from('terr_do_not_visit_houses')
      .update({
        last_ratified_at: nowIso,
        last_ratified_by: state.profile.id
      })
      .eq('id', item.id);

    if (error) {
      showToast('Error al ratificar casa: ' + error.message, 'error');
      return false;
    }
  }

  showToast('Ratificado: se reinició el ciclo de 12 meses', 'success');
  await loadAnnualReviewData();
  return true;
}

export async function handleRectifyItem(item) {
  const nowIso = new Date().toISOString();

  if (item.entityType === 'apartment') {
    const { error } = await supabase
      .from('terr_apartments')
      .update({
        status: 'active',
        status_changed_at: nowIso,
        status_changed_by: state.profile.id,
        last_ratified_at: null
      })
      .eq('id', item.id);

    if (error) {
      showToast('Error al rectificar: ' + error.message, 'error');
      return false;
    }

    await supabase.from('terr_apartment_logs').insert({
      congregation_id: state.congregation.id,
      apartment_id: item.id,
      user_id: state.profile.id,
      action: 'rectified_to_active'
    });
  } else {
    const { error } = await supabase
      .from('terr_do_not_visit_houses')
      .delete()
      .eq('id', item.id);

    if (error) {
      showToast('Error al rectificar casa: ' + error.message, 'error');
      return false;
    }
  }

  showToast('Rectificado: volvió al servicio activo', 'success');
  await loadAnnualReviewData();
  return true;
}

async function handleReenableSingleDncPhone(phoneId, batchId) {
  if (!canReenableDncPhone()) {
    showToast('No tenés permisos para habilitar números de este lote.', 'error');
    return false;
  }

  const nowIso = new Date().toISOString();
  const userId = state.profile?.id || null;

  const { error: updatePhoneErr } = await supabase
    .from('terr_telephones')
    .update({
      status: 'active',
      dnc_batch_id: null,
      dnc_marked_at: null,
      dnc_marked_by: null,
      package_number: null,
      package_position: null,
      last_result: 'rectified'
    })
    .eq('id', phoneId)
    .eq('congregation_id', state.congregation.id);

  if (updatePhoneErr) {
    showToast('Error al habilitar el número: ' + updatePhoneErr.message, 'error');
    return false;
  }

  await ensurePackagesAssigned();

  await supabase.from('terr_telephone_logs').insert({
    congregation_id: state.congregation.id,
    telephone_id: phoneId,
    user_id: userId,
    action: 'rectified',
    package_number: null,
    dnc_batch_id: batchId || null
  });

  if (batchId) {
    const { data: remainingDnc } = await supabase
      .from('terr_telephones')
      .select('id')
      .eq('congregation_id', state.congregation.id)
      .eq('dnc_batch_id', batchId)
      .eq('status', 'do_not_call');

    const remainingCount = remainingDnc ? remainingDnc.length : 0;
    const batchPatch = {
      item_count: remainingCount,
      updated_at: nowIso
    };
    if (remainingCount === 0) {
      batchPatch.status = 'completed';
    }

    await supabase
      .from('terr_dnc_review_batches')
      .update(batchPatch)
      .eq('id', batchId);
  }

  showToast('Número habilitado y agregado al paquete activo', 'success');
  return true;
}

export function renderRevisionAnualView(container, onDataChanged) {
  if (!canManageAnnualReviews()) {
    container.innerHTML = `
      <div class="bg-white p-6 rounded-2xl border border-slate-200 text-center text-sm text-slate-600">
        No tenés permisos para gestionar revisiones anuales.
      </div>`;
    return;
  }

  const allItems = state.reviewItems || [];
  const yellowCount = state.reviewAlertsCount?.yellow || 0;
  const redCount = state.reviewAlertsCount?.red || 0;
  const dncAlertCount = state.reviewAlertsCount?.dnc || 0;
  const alertItems = allItems.filter((i) => i.alertLevel !== 'normal');
  const clusters = buildDiameter400Clusters(alertItems);

  let visibleList = activeSubFilter === 'alerts' ? alertItems : allItems;
  if (statusTypeFilter !== 'ALL') {
    visibleList = visibleList.filter((i) => i.status === statusTypeFilter);
  }
  if (searchFilter.trim()) {
    const q = searchFilter.toLowerCase().trim();
    visibleList = visibleList.filter(
      (i) =>
        i.address.toLowerCase().includes(q) ||
        i.subterritoryCode.toLowerCase().includes(q) ||
        i.notes.toLowerCase().includes(q)
    );
  }

  container.innerHTML = `
    <div class="space-y-4">
      <div class="grid grid-cols-2 gap-2.5">
        <div class="bg-amber-50 border border-amber-300 p-3.5 rounded-2xl">
          <div class="text-[11px] font-extrabold uppercase text-amber-900">⚠️ Aviso (10–12 meses)</div>
          <div class="text-2xl font-black text-amber-800 mt-0.5">${yellowCount}</div>
          <div class="text-[11px] text-amber-700">Próximos a revisión anual</div>
        </div>
        <div class="bg-rose-50 border border-rose-300 p-3.5 rounded-2xl">
          <div class="text-[11px] font-extrabold uppercase text-rose-900">🚨 Vencidos (≥ 12 meses)</div>
          <div class="text-2xl font-black text-rose-700 mt-0.5">${redCount}</div>
          <div class="text-[11px] text-rose-700">Ventana 12–14m para verificar</div>
        </div>
      </div>

      <div class="bg-white p-2 rounded-2xl border border-slate-200 grid grid-cols-2 sm:grid-cols-4 gap-1.5">
        <button data-rev-tab="alerts"
          class="rev-tab-btn py-2 px-2 rounded-xl text-xs font-extrabold transition ${
            activeSubFilter === 'alerts'
              ? 'bg-blue-900 text-white'
              : 'text-slate-600 hover:bg-slate-100'
          }">
          🔔 Alertas (${alertItems.length})
        </button>
        <button data-rev-tab="clusters"
          class="rev-tab-btn py-2 px-2 rounded-xl text-xs font-extrabold transition ${
            activeSubFilter === 'clusters'
              ? 'bg-blue-900 text-white'
              : 'text-slate-600 hover:bg-slate-100'
          }">
          📍 Zonas 400m (${clusters.length})
        </button>
        <button data-rev-tab="all_restricted"
          class="rev-tab-btn py-2 px-2 rounded-xl text-xs font-extrabold transition ${
            activeSubFilter === 'all_restricted'
              ? 'bg-blue-900 text-white'
              : 'text-slate-600 hover:bg-slate-100'
          }">
          🚫 Todos (${allItems.length})
        </button>
        <button data-rev-tab="dnc_batches"
          class="rev-tab-btn py-2 px-2 rounded-xl text-xs font-extrabold transition ${
            activeSubFilter === 'dnc_batches'
              ? 'bg-blue-900 text-white'
              : dncAlertCount > 0
                ? 'bg-rose-50 text-rose-800 hover:bg-rose-100'
                : 'text-slate-600 hover:bg-slate-100'
          }">
          📞 Lotes DNC (${dncBatchesList.length})${dncAlertCount > 0 ? ` · ${dncAlertCount}` : ''}
        </button>
      </div>

      ${
        activeSubFilter === 'clusters'
          ? renderClustersSectionHtml(clusters)
          : activeSubFilter === 'dnc_batches'
            ? renderDncBatchesAssignmentHtml()
            : renderItemsListSectionHtml(visibleList)
      }
    </div>
  `;

  document.querySelectorAll('.rev-tab-btn').forEach((btn) => {
    btn.onclick = () => {
      activeSubFilter = btn.getAttribute('data-rev-tab');
      renderRevisionAnualView(container, onDataChanged);
    };
  });

  const searchInput = document.getElementById('rev-search-input');
  if (searchInput) {
    searchInput.oninput = (e) => {
      searchFilter = e.target.value;
      renderRevisionAnualView(container, onDataChanged);
      const inp = document.getElementById('rev-search-input');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    };
  }

  const typeSelect = document.getElementById('rev-type-filter');
  if (typeSelect) {
    typeSelect.onchange = (e) => {
      statusTypeFilter = e.target.value;
      renderRevisionAnualView(container, onDataChanged);
    };
  }

  document.querySelectorAll('.btn-ratify-item').forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.getAttribute('data-uid');
      const item = state.reviewItems.find((x) => x.uid === uid);
      if (!item) return;
      btn.disabled = true;
      const ok = await handleRatifyItem(item);
      if (ok) {
        if (onDataChanged) await onDataChanged();
        renderRevisionAnualView(container, onDataChanged);
      } else {
        btn.disabled = false;
      }
    };
  });

  document.querySelectorAll('.btn-rectify-item').forEach((btn) => {
    btn.onclick = async () => {
      const uid = btn.getAttribute('data-uid');
      const item = state.reviewItems.find((x) => x.uid === uid);
      if (!item) return;
      if (!confirm(`¿Reactivar "${item.address}" para el servicio activo?`)) return;
      btn.disabled = true;
      const ok = await handleRectifyItem(item);
      if (ok) {
        if (onDataChanged) await onDataChanged();
        renderRevisionAnualView(container, onDataChanged);
      } else {
        btn.disabled = false;
      }
    };
  });

  document.querySelectorAll('.btn-ratify-cluster').forEach((btn) => {
    btn.onclick = async () => {
      const cId = btn.getAttribute('data-cluster-id');
      const cluster = clusters.find((c) => c.id === cId);
      if (!cluster) return;
      if (!confirm(`¿Ratificar los ${cluster.items.length} registros de esta zona de 400m?`)) return;
      btn.disabled = true;
      for (const it of cluster.items) {
        await handleRatifyItem(it);
      }
      if (onDataChanged) await onDataChanged();
      renderRevisionAnualView(container, onDataChanged);
    };
  });

  document.querySelectorAll('.btn-reenable-dnc-phone').forEach((btn) => {
    btn.onclick = async () => {
      if (!canReenableDncPhone()) {
        showToast('No tenés permisos para habilitar números.', 'error');
        return;
      }
      const phoneId = btn.getAttribute('data-phone-id');
      const batchId = btn.getAttribute('data-batch-id');
      const phoneNumber = btn.getAttribute('data-phone-number') || 'este número';
      if (!phoneId) return;

      if (!confirm(`¿Habilitar nuevamente el teléfono "${phoneNumber}" para llamados activos?`)) {
        return;
      }

      btn.disabled = true;
      const ok = await handleReenableSingleDncPhone(phoneId, batchId);
      if (ok) {
        await loadAnnualReviewData();
        if (onDataChanged) await onDataChanged();
        renderRevisionAnualView(container, onDataChanged);
      } else {
        btn.disabled = false;
      }
    };
  });

  document.querySelectorAll('.btn-save-dnc-assign').forEach((btn) => {
    btn.onclick = async () => {
      const batchId = btn.getAttribute('data-dnc-batch-id');
      const batch = dncBatchesList.find((b) => b.id === batchId);
      if (!batch) return;

      const selectEl = document.getElementById(`dnc-assign-select-${batchId}`);
      const selectedConductorId = selectEl ? selectEl.value : '';
      const conductor = conductorUsersList.find((c) => c.id === selectedConductorId) || null;

      btn.disabled = true;
      const nowIso = new Date().toISOString();

      let nextStatus = batch.status;
      if (conductor) {
        if (batch.status !== 'completed') {
          nextStatus = 'assigned_review';
        }
      } else if (batch.status === 'assigned_review') {
        nextStatus = (batch.item_count || 0) >= DNC_BATCH_SIZE ? 'waiting' : 'collecting';
      }

      const { error } = await supabase
        .from('terr_dnc_review_batches')
        .update({
          assigned_to: conductor ? conductor.id : null,
          assigned_to_name: conductor ? conductor.plainName : null,
          status: nextStatus,
          updated_at: nowIso
        })
        .eq('id', batchId);

      if (error) {
        showToast('Error al asignar lote DNC: ' + error.message, 'error');
        btn.disabled = false;
        return;
      }

      showToast(
        conductor
          ? `Lote DNC #${batch.batch_number} asignado a ${conductor.plainName}`
          : `Asignación quitada del Lote DNC #${batch.batch_number}`,
        'success'
      );

      await loadAnnualReviewData();
      if (onDataChanged) await onDataChanged();
      renderRevisionAnualView(container, onDataChanged);
    };
  });
}

function renderDncBatchesAssignmentHtml() {
  if (!dncBatchesList || dncBatchesList.length === 0) {
    return `
      <div class="bg-white p-8 rounded-2xl border border-slate-200 text-center text-sm text-slate-500">
        No hay lotes de números "No llamar" registrados aún.
      </div>`;
  }

  const allowReenablePerPhone = canReenableDncPhone();

  return `
    <div class="space-y-3">
      <div class="bg-blue-50 border border-blue-200 p-3 rounded-xl text-xs text-blue-950 space-y-1">
        <div>
          📞 Podés asignar cualquier lote de "No llamar" a un <b>conductor</b>, <b>aunque todavía no tenga los 10 números</b>.
        </div>
        <div class="text-[11px] text-blue-800">
          El conteo automático de <b>10 a 14 meses</b> comienza recién cuando el lote completa los 10 números. El conductor asignado lo verá en su pestaña <b>Teléfonos</b>.
        </div>
      </div>

      ${dncBatchesList
        .map((b) => {
          const info = getDncBatchStateInfo(b);
          const count = b.item_count || 0;
          const phonesInBatch = dncPhonesByBatchId.get(b.id) || [];

          return `
            <div class="p-4 rounded-2xl shadow-sm border ${info.cardClass} space-y-3">
              <div class="flex items-start justify-between gap-2">
                <div class="w-full">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <span class="text-sm font-black text-slate-900">
                      Lote DNC #${b.batch_number}
                    </span>
                    <span class="text-[11px] font-extrabold px-2 py-0.5 rounded-full border ${info.badgeClass}">
                      ${escapeHtml(info.label)}
                    </span>
                  </div>
                  <div class="text-xs text-slate-600 mt-1">
                    <b>${count}/${DNC_BATCH_SIZE}</b> números${
                      b.completed_at ? ` · Completado ${formatRelativeDate(b.completed_at)}` : ''
                    }
                  </div>
                  ${
                    phonesInBatch.length > 0
                      ? `<div class="mt-2 flex flex-wrap gap-1.5">
                          ${phonesInBatch
                            .map((p) => {
                              const isDnc = p.status === 'do_not_call';
                              const labelText = `${p.phone_number}${
                                p.holder_name ? ` · ${p.holder_name}` : ''
                              }`;
                              return `
                                <span class="inline-flex items-center gap-1.5 text-xs font-extrabold ${
                                  isDnc
                                    ? 'bg-white text-slate-900 border-slate-200'
                                    : 'bg-emerald-50 text-emerald-900 border-emerald-200'
                                } px-2.5 py-1 rounded-lg border">
                                  <span>${escapeHtml(labelText)}</span>
                                  ${
                                    allowReenablePerPhone && isDnc
                                      ? `<button type="button"
                                          data-phone-id="${p.id}"
                                          data-batch-id="${b.id}"
                                          data-phone-number="${escapeHtml(p.phone_number)}"
                                          class="btn-reenable-dnc-phone bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] font-extrabold px-2 py-0.5 rounded-md transition"
                                          title="Habilitar este número nuevamente">
                                          ↩ Habilitar
                                        </button>`
                                      : ''
                                  }
                                </span>
                              `;
                            })
                            .join('')}
                        </div>`
                      : ''
                  }
                  ${
                    b.assigned_to_name
                      ? `<div class="text-xs font-extrabold text-blue-900 mt-2">
                          👤 Asignado a: ${escapeHtml(b.assigned_to_name)}
                        </div>`
                      : `<div class="text-[11px] text-slate-500 mt-2">Sin conductor asignado</div>`
                  }
                </div>
              </div>

              <div class="flex flex-col sm:flex-row gap-2 pt-2 border-t border-slate-200/70">
                <select id="dnc-assign-select-${b.id}"
                  class="flex-1 px-3 py-2 rounded-xl border border-slate-300 text-xs font-bold bg-white">
                  <option value="">-- Sin asignar --</option>
                  ${conductorUsersList
                    .map(
                      (c) =>
                        `<option value="${c.id}" ${b.assigned_to === c.id ? 'selected' : ''}>${escapeHtml(
                          c.displayName
                        )}</option>`
                    )
                    .join('')}
                </select>
                <button type="button" data-dnc-batch-id="${b.id}"
                  class="btn-save-dnc-assign bg-blue-900 hover:bg-blue-800 text-white font-extrabold px-4 py-2 rounded-xl text-xs shrink-0 transition">
                  Guardar asignación
                </button>
              </div>
              ${
                conductorUsersList.length === 0
                  ? `<p class="text-[11px] text-amber-800">
                      No hay usuarios aprobados con rol <b>Conductor</b> en esta congregación.
                    </p>`
                  : ''
              }
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderClustersSectionHtml(clusters) {
  if (clusters.length === 0) {
    return `
      <div class="bg-white p-8 rounded-2xl border border-slate-200 text-center text-sm text-slate-500">
        No hay registros pendientes de revisión (≥ 10 meses) para agrupar por proximidad.
      </div>`;
  }

  return `
    <div class="space-y-3">
      <div class="bg-blue-50 border border-blue-200 p-3 rounded-xl text-xs text-blue-950">
        📍 Agrupación automática con <b>diámetro máximo de 400 m</b> entre extremos para optimizar recorridos de verificación en campo.
      </div>
      ${clusters
        .map((c) => {
          const mapsLink =
            c.centerLat != null && c.centerLng != null
              ? `https://www.google.com/maps/search/?api=1&query=${c.centerLat},${c.centerLng}`
              : null;

          return `
            <div class="bg-white p-4 rounded-2xl shadow-sm border ${
              c.hasRed ? 'border-rose-300' : 'border-amber-300'
            } space-y-3">
              <div class="flex items-center justify-between gap-2">
                <div>
                  <span class="text-xs font-black uppercase px-2.5 py-0.5 rounded-full ${
                    c.hasRed ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'
                  }">
                    Zona #${c.index} · ${c.items.length} ${c.items.length === 1 ? 'punto' : 'puntos'}
                  </span>
                  <div class="text-xs text-slate-500 mt-1">
                    Antigüedad máx.: <b>${Math.round(c.maxDays / 30)} meses</b> (${c.maxDays} días)
                  </div>
                </div>
                <div class="flex items-center gap-1.5">
                  ${
                    mapsLink
                      ? `<a href="${mapsLink}" target="_blank" rel="noopener noreferrer"
                          class="bg-blue-50 hover:bg-blue-100 text-blue-900 font-bold px-3 py-2 rounded-xl text-xs border border-blue-200">
                          🗺️ Mapa
                        </a>`
                      : ''
                  }
                  <button data-cluster-id="${c.id}"
                    class="btn-ratify-cluster bg-slate-900 hover:bg-slate-800 text-white font-bold px-3 py-2 rounded-xl text-xs">
                    ✓ Ratificar zona
                  </button>
                </div>
              </div>

              <div class="divide-y divide-slate-100 border-t border-slate-100 pt-2">
                ${c.items
                  .map(
                    (it) => `
                    <div class="py-2 flex items-center justify-between gap-2 text-xs">
                      <div class="min-w-0">
                        <div class="font-bold text-slate-900 truncate">${escapeHtml(it.address)}</div>
                        <div class="text-[11px] text-slate-500">
                          Terr. ${escapeHtml(it.subterritoryCode)} · ${
                            it.status === 'do_not_visit' ? '🚫 No Visitar' : '❓ No Existe'
                          } · ${Math.round(it.elapsedDays / 30)} meses
                        </div>
                      </div>
                      <div class="flex items-center gap-1 shrink-0">
                        <button data-uid="${it.uid}"
                          class="btn-ratify-item bg-amber-100 hover:bg-amber-200 text-amber-900 font-bold px-2.5 py-1.5 rounded-lg text-[11px]">
                          Ratificar
                        </button>
                        <button data-uid="${it.uid}"
                          class="btn-rectify-item bg-emerald-100 hover:bg-emerald-200 text-emerald-900 font-bold px-2.5 py-1.5 rounded-lg text-[11px]">
                          Rectificar
                        </button>
                      </div>
                    </div>
                  `
                  )
                  .join('')}
              </div>
            </div>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderItemsListSectionHtml(list) {
  return `
    <div class="space-y-3">
      <div class="bg-white p-3 rounded-2xl border border-slate-200 flex flex-col sm:flex-row gap-2">
        <input type="search" id="rev-search-input" value="${escapeHtml(searchFilter)}"
          placeholder="Buscar por calle, altura o territorio..."
          class="flex-1 px-3 py-2 rounded-xl border border-slate-300 text-xs" />
        <select id="rev-type-filter"
          class="px-3 py-2 rounded-xl border border-slate-300 text-xs font-bold bg-white">
          <option value="ALL" ${statusTypeFilter === 'ALL' ? 'selected' : ''}>Todos los estados</option>
          <option value="do_not_visit" ${statusTypeFilter === 'do_not_visit' ? 'selected' : ''}>🚫 Solo No Visitar</option>
          <option value="does_not_exist" ${statusTypeFilter === 'does_not_exist' ? 'selected' : ''}>❓ Solo No Existe</option>
        </select>
      </div>

      ${
        list.length === 0
          ? `<div class="bg-white p-8 rounded-2xl border border-slate-200 text-center text-sm text-slate-500">
              No hay registros en esta categoría.
            </div>`
          : `<div class="space-y-2.5">
              ${list
                .map((it) => {
                  const months = Math.floor(it.elapsedDays / 30);
                  const isOverdue14 = it.elapsedDays > DAYS_14_MONTHS;
                  const badgeClass =
                    it.alertLevel === 'red'
                      ? 'bg-rose-100 text-rose-800 border-rose-200'
                      : it.alertLevel === 'yellow'
                        ? 'bg-amber-100 text-amber-900 border-amber-200'
                        : 'bg-slate-100 text-slate-700 border-slate-200';

                  return `
                    <div class="bg-white p-4 rounded-2xl shadow-sm border border-slate-200 space-y-2.5">
                      <div class="flex items-start justify-between gap-2">
                        <div>
                          <div class="flex flex-wrap items-center gap-1.5">
                            <span class="text-[11px] font-extrabold bg-blue-50 text-blue-900 px-2 py-0.5 rounded">
                              Terr. ${escapeHtml(it.subterritoryCode)}
                            </span>
                            <span class="text-[11px] font-bold px-2 py-0.5 rounded border ${badgeClass}">
                              ${months} ${months === 1 ? 'mes' : 'meses'} (${it.elapsedDays}d)${
                                isOverdue14 ? ' · +14m' : ''
                              }
                            </span>
                            <span class="text-[11px] font-bold ${
                              it.status === 'do_not_visit' ? 'text-rose-700' : 'text-slate-600'
                            }">
                              ${it.status === 'do_not_visit' ? '🚫 No Visitar' : '❓ No Existe'}
                            </span>
                          </div>
                          <div class="font-extrabold text-slate-900 text-sm mt-1">
                            ${escapeHtml(it.address)}
                          </div>
                          ${
                            it.notes
                              ? `<p class="text-xs text-slate-500 mt-0.5">${escapeHtml(it.notes)}</p>`
                              : ''
                          }
                        </div>
                      </div>

                      <div class="grid grid-cols-2 gap-2 pt-1 border-t border-slate-100">
                        <button data-uid="${it.uid}"
                          class="btn-ratify-item py-2 px-3 rounded-xl bg-amber-500 hover:bg-amber-400 text-slate-950 font-extrabold text-xs transition">
                          ✓ Ratificar (12 meses)
                        </button>
                        <button data-uid="${it.uid}"
                          class="btn-rectify-item py-2 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs transition">
                          ↺ Rectificar (Reactivar)
                        </button>
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>`
      }
    </div>
  `;
}
