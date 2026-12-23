export const MODULE_ID = "ambient-sound-groups";
export const SOCKET_NAME = `module.${MODULE_ID}`;

export const PLAYBACK_MODES = {
  SEQUENTIAL: "sequential",
  LOOP: "loop",
  SHUFFLE: "shuffle"
};

export const MODE_META = {
  [PLAYBACK_MODES.SEQUENTIAL]: {
    label: "Sequencial (próxima faixa automática)",
    icon: "fa-repeat"
  },
  [PLAYBACK_MODES.LOOP]: {
    label: "Repetir faixa atual",
    icon: "fa-1"
  },
  [PLAYBACK_MODES.SHUFFLE]: {
    label: "Aleatório (Shuffle)",
    icon: "fa-shuffle"
  }
};

export const VOLUME_MODES = {
  RELATIVE: "relative",
  UNIFORM: "uniform",
  DISABLED: "disabled"
};

export const VOLUME_MODE_META = {
  [VOLUME_MODES.RELATIVE]: {
    label: "Mestre Relativo (cada som mantém sua proporção: base × mestre)",
    icon: "fa-volume-high",
    short: "Rel"
  },
  [VOLUME_MODES.UNIFORM]: {
    label: "Uniforme (todos os sons do grupo no mesmo volume)",
    icon: "fa-equals",
    short: "Uni"
  },
  [VOLUME_MODES.DISABLED]: {
    label: "Desabilitado (controle de volume livre em cada AmbientSound)",
    icon: "fa-lock",
    short: "Off"
  }
};

/**
 * Format seconds as mm:ss.
 * @param {number} seconds
 * @returns {string}
 */
export function formatTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}
