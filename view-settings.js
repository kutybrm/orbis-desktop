import {t} from './localization.js';

export const SORT_OPTIONS = [
    ['name', t('Name')],
    ['kind', t('Kind')],
    ['modified', t('Date Modified')],
    ['size', t('Size')],
    ['manual', t('Snap to Grid')],
    ['free', t('None')],
];
export const VIEW_RANGES = [
    ['icon-size', t('Icon size'), 32, 112],
    ['grid-gap', t('Grid spacing'), 0, 36],
    ['label-size', t('Text size'), 10, 18],
];
export const VIEW_TOGGLES = [
    ['label-on-right', t('Labels to the right of icons')],
    ['show-icon-previews', t('Show icon previews')],
    ['use-system-folder-icons', t('Use system folder icons')],
];
