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
