import { MODULE_ID } from "./constants.js";

const UNGROUPED_KEY = "__asg_ungrouped__";
const collapsedState = new Map();

/**
 * Extract an AmbientSound document ID from a sidebar DOM item.
 * @param {HTMLElement} el
 * @returns {string|null}
 */
function resolveSoundId(el) {
  if (!el?.dataset) return null;
  const direct =
    el.dataset.documentId ||
    el.dataset.entryId ||
    el.dataset.placeableId ||
    el.dataset.soundId ||
    el.dataset.id;
  if (direct && canvas?.scene?.sounds?.has(direct)) return direct;

  if (el.dataset.uuid) {
    const parts = el.dataset.uuid.split(".");
    const maybeId = parts[parts.length - 1];
    if (maybeId && canvas?.scene?.sounds?.has(maybeId)) return maybeId;
  }

  return null;
}

/**
 * Locate the Foundry V14 Ambient Sounds placeables sidebar container if currently rendered.
 * @param {HTMLElement} [preferredRoot]
 * @returns {HTMLElement|null}
 */
function findAmbientSoundsSidebarRoot(preferredRoot = null) {
  const candidates = [];
  if (preferredRoot instanceof HTMLElement) candidates.push(preferredRoot);

  // Search standard sidebar & popout containers
  const sidebar = document.querySelector("#sidebar");
  if (sidebar) candidates.push(sidebar);
  document.querySelectorAll(".application").forEach((appEl) => {
    if (appEl.id !== "asg-dj-deck") candidates.push(appEl);
  });

  for (const root of candidates) {
    // Check if this container holds the "Filter Ambient Sounds" input or AmbientSound items
    const filterInput = root.querySelector(
      'input[placeholder*="Ambient Sound" i], input[aria-label*="Ambient Sound" i]'
    );
    if (filterInput) {
      return filterInput.closest("section, .tab, .window-content, .application") ?? root;
    }

    // Fallback: check if any direct list items resolve to canvas.scene.sounds IDs
    const items = root.querySelectorAll(
      "li[data-document-id], li[data-entry-id], li[data-placeable-id], li[data-uuid*='AmbientSound']"
    );
    for (const item of items) {
      if (resolveSoundId(item)) {
        return item.closest("section, .tab, .window-content, .application") ?? root;
      }
    }
  }
  return null;
}

/**
 * Return AmbientSound IDs currently selected in the sidebar UI or controlled on the canvas.
 * @returns {string[]}
 */
export function getSelectedAmbientSoundIds() {
  const ids = new Set();

  // 1. Canvas controlled AmbientSounds
  if (canvas?.sounds?.controlled?.length) {
    for (const p of canvas.sounds.controlled) {
      if (p?.document?.id) ids.add(p.document.id);
    }
  }

  // 2. Sidebar highlighted / active / selected items
  const sidebarRoot = findAmbientSoundsSidebarRoot();
  if (sidebarRoot) {
    sidebarRoot
      .querySelectorAll(
        "li.active, li.selected, li.controlled, li[aria-selected='true']"
      )
      .forEach((li) => {
        const id = resolveSoundId(li);
        if (id) ids.add(id);
      });
  }

  return Array.from(ids);
}

/**
 * Make sidebar AmbientSound items draggable and organize them into collapsible group sections.
 * Moves existing DOM <li> nodes without cloning so Foundry's native click/dblclick/context listeners stay intact.
 * @param {import("./sync-manager.js").AmbientSoundGroupManager} manager
 * @param {HTMLElement} [preferredRoot]
 */
export function enhanceAmbientSoundsSidebar(manager, preferredRoot = null) {
  if (!game.user.isGM || !canvas?.scene) return;

  const root = findAmbientSoundsSidebarRoot(preferredRoot);
  if (!root) return;

  // Collect all AmbientSound list items anywhere inside the sidebar list
  const candidateItems = Array.from(
    root.querySelectorAll(
      "li[data-document-id], li[data-entry-id], li[data-placeable-id], li[data-uuid*='AmbientSound'], li[data-id]"
    )
  ).filter((li) => !li.classList.contains("asg-sidebar-group-item") && Boolean(resolveSoundId(li)));

  if (!candidateItems.length) return;

  // Find the main list container (either existing wrapper's parent or the first item's parent list)
  const existingWrapper = root.querySelector(".asg-sidebar-groups-container");
  const listContainer =
    existingWrapper?.parentElement ??
    candidateItems[0].closest("ol, ul") ??
    candidateItems[0].parentElement;

  if (!listContainer) return;

  // Bind dragstart on every AmbientSound item
  for (const li of candidateItems) {
    const soundId = resolveSoundId(li);
    if (!soundId) continue;

    li.setAttribute("draggable", "true");
    if (!li.dataset.asgDragBound) {
      li.dataset.asgDragBound = "1";
      li.addEventListener("dragstart", (ev) => {
        const id = resolveSoundId(li);
        const doc = id ? canvas.scene.sounds.get(id) : null;
        if (!doc) return;
        ev.dataTransfer.effectAllowed = "move";
        ev.dataTransfer.setData("application/x-asg-sound", id);
        ev.dataTransfer.setData(
          "text/plain",
          JSON.stringify({ type: "AmbientSound", id, uuid: doc.uuid })
        );
      });
    }
  }

  // Bucket items by group name
  const grouped = new Map();
  const ungrouped = [];

  for (const li of candidateItems) {
    const id = resolveSoundId(li);
    const doc = canvas.scene.sounds.get(id);
    const groupName = (doc?.getFlag(MODULE_ID, "group") ?? "").trim();
    if (groupName) {
      if (!grouped.has(groupName)) grouped.set(groupName, []);
      grouped.get(groupName).push(li);
    } else {
      ungrouped.push(li);
    }
  }

  // Also include empty groups that exist in scene flags so the user can drag into them in the sidebar
  for (const gName of manager.getSceneGroupNames(canvas.scene)) {
    if (!grouped.has(gName)) grouped.set(gName, []);
  }

  // Build or reuse the wrapper container
  let wrapper = existingWrapper;
  if (!wrapper) {
    wrapper = document.createElement("div");
    wrapper.className = "asg-sidebar-groups-container";
    listContainer.prepend(wrapper);
  }

  // Clear old <details> shells (items are about to be re-homed into fresh shells)
  // First detach items safely so they don't get lost when clearing wrapper
  const frag = document.createDocumentFragment();
  const sortedGroupNames = Array.from(grouped.keys()).sort((a, b) => a.localeCompare(b));

  const createGroupSection = (key, label, items, isUngrouped = false) => {
    const details = document.createElement("details");
    details.className = `asg-sidebar-group ${isUngrouped ? "is-ungrouped" : ""}`;
    details.dataset.asgGroup = isUngrouped ? "" : key;
    details.open = collapsedState.has(key) ? !collapsedState.get(key) : true;

    details.addEventListener("toggle", () => {
      collapsedState.set(key, !details.open);
    });

    const summary = document.createElement("summary");
    summary.className = "asg-sidebar-group-header";
    summary.innerHTML = `
      <span class="asg-sidebar-group-title">
        <i class="fa-solid ${isUngrouped ? "fa-folder-open" : "fa-sliders"}"></i>
        <span>${foundry.utils.escapeHTML(label)}</span>
      </span>
      <span class="asg-sidebar-group-count">${items.length}</span>
    `;

    // Allow dropping AmbientSounds directly onto sidebar group sections to move/unlink them
    const onDragOver = (ev) => {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "move";
      details.classList.add("is-drag-over");
    };
    const onDragLeave = () => {
      details.classList.remove("is-drag-over");
    };
    const onDrop = async (ev) => {
      ev.preventDefault();
      details.classList.remove("is-drag-over");
      const soundId = extractDroppedSoundId(ev);
      if (!soundId) return;
      if (isUngrouped) {
        await manager.removeSoundFromGroup(soundId);
      } else {
        await manager.addSoundsToGroup(key, [soundId]);
      }
    };

    details.addEventListener("dragover", onDragOver);
    details.addEventListener("dragleave", onDragLeave);
    details.addEventListener("drop", onDrop);

    const ul = document.createElement("ul");
    ul.className = "asg-sidebar-group-list";
    for (const item of items) {
      ul.appendChild(item);
    }

    details.appendChild(summary);
    details.appendChild(ul);
    return details;
  };

  for (const gName of sortedGroupNames) {
    frag.appendChild(createGroupSection(gName, gName, grouped.get(gName), false));
  }

  if (ungrouped.length > 0 || sortedGroupNames.length > 0) {
    frag.appendChild(createGroupSection(UNGROUPED_KEY, "Sem Grupo", ungrouped, true));
  }

  wrapper.replaceChildren(frag);
}

/**
 * Helper to extract a dropped AmbientSound ID from a DragEvent.
 * @param {DragEvent} ev
 * @returns {string|null}
 */
export function extractDroppedSoundId(ev) {
  const direct = ev.dataTransfer?.getData("application/x-asg-sound");
  if (direct && canvas?.scene?.sounds?.has(direct)) return direct;

  const rawText = ev.dataTransfer?.getData("text/plain");
  if (!rawText) return null;

  try {
    const parsed = JSON.parse(rawText);
    if (parsed?.id && canvas?.scene?.sounds?.has(parsed.id)) return parsed.id;
    if (parsed?.uuid) {
      const parts = String(parsed.uuid).split(".");
      const maybeId = parts[parts.length - 1];
      if (maybeId && canvas?.scene?.sounds?.has(maybeId)) return maybeId;
    }
  } catch {
    if (canvas?.scene?.sounds?.has(rawText.trim())) return rawText.trim();
  }
  return null;
}
