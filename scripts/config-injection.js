import { MODULE_ID } from "./constants.js";

/**
 * Inject the "Grupo de Áudio" field into Foundry's AmbientSoundConfig dialog.
 * Supports both V13/V14 ApplicationV2 (HTMLElement) and legacy jQuery wrappers.
 * @param {AmbientSoundConfig} app
 * @param {HTMLElement|JQuery} html
 */
export function injectAmbientSoundGroupField(app, html) {
  const root = html instanceof HTMLElement ? html : html?.[0];
  if (!root) return;

  // Avoid duplicate injection on re-render
  if (root.querySelector(".asg-config-fieldset")) return;

  const doc = app.document;
  const currentGroup = doc?.getFlag(MODULE_ID, "group") ?? "";
  const scene = doc?.parent ?? canvas?.scene;

  const existingGroups = new Set();
  if (scene?.sounds) {
    for (const s of scene.sounds) {
      const g = (s.getFlag(MODULE_ID, "group") ?? "").trim();
      if (g) existingGroups.add(g);
    }
  }

  const datalistId = `asg-group-list-${doc?.id ?? foundry.utils.randomID()}`;
  const optionsHtml = Array.from(existingGroups)
    .sort((a, b) => a.localeCompare(b))
    .map((g) => `<option value="${foundry.utils.escapeHTML(g)}"></option>`)
    .join("");

  const fieldset = document.createElement("fieldset");
  fieldset.className = "asg-config-fieldset";
  fieldset.innerHTML = `
    <legend><i class="fa-solid fa-sliders"></i> Ambient Sound Groups</legend>
    <div class="form-group">
      <label for="asg-group-input">Grupo de Áudio</label>
      <div class="form-fields">
        <input
          id="asg-group-input"
          type="text"
          name="flags.${MODULE_ID}.group"
          value="${foundry.utils.escapeHTML(currentGroup)}"
          list="${datalistId}"
          placeholder="Ex.: Pista Principal, VIP, Bar..."
          autocomplete="off"
        />
        <datalist id="${datalistId}">
          ${optionsHtml}
        </datalist>
      </div>
      <p class="hint">
        AmbientSounds com o mesmo nome de grupo tocam a mesma playlist e ficam sincronizados na barra de tempo (mantendo raio, níveis e Muffled Effect individuais).
      </p>
    </div>
  `;

  // Insert inside the scrollable form body (right after the first fieldset, e.g. Source)
  const firstFieldset = root.querySelector("fieldset");
  if (firstFieldset) {
    firstFieldset.after(fieldset);
    return;
  }

  const scrollable = root.querySelector(".scrollable, .window-content");
  if (scrollable) {
    scrollable.appendChild(fieldset);
    return;
  }

  const footer = root.querySelector("footer, .form-footer");
  if (footer?.parentElement) {
    footer.before(fieldset);
    return;
  }

  const form = root.matches("form") ? root : root.querySelector("form");
  (form ?? root).appendChild(fieldset);
}
