import type { DeckAccess } from '@/types/deck';

export type CommerceTarget = {
  access: DeckAccess;
  id: string;
  installationStatus?: 'installed' | 'not_owned' | 'pending' | 'failed';
  kind: 'deck' | 'bundle';
  title: string;
};

export type CommerceProductState =
  | { status: 'loading' }
  | { status: 'unavailable'; reason: 'not_configured' | 'product_unavailable' | 'store_unavailable' | 'service_unavailable' }
  | { status: 'offline' }
  | { status: 'available'; localizedPrice: string; blocked?: boolean; errorMessage?: string }
  | { status: 'purchasing'; localizedPrice: string; waitingForStore?: boolean }
  | { status: 'pending' }
  | { status: 'verifying' }
  | { status: 'preparing'; progress?: number }
  | { status: 'retry'; message?: string }
  | { status: 'owned'; source: 'purchase' | 'bundle' | 'included' | 'all_access' };

export type CommerceAction = 'none' | 'purchase' | 'retry';

export type CommercePresentation = {
  action: CommerceAction;
  busy: boolean;
  buttonLabel: string;
  copy: string;
  title: string;
  tone: 'muted' | 'primary' | 'success' | 'warning';
};

type InstallationStatus = NonNullable<CommerceTarget['installationStatus']>;

export function entitledCommerceState(
  source: Extract<CommerceProductState, { status: 'owned' }>['source'],
  installationStatuses: readonly (InstallationStatus | undefined)[],
): CommerceProductState {
  if (installationStatuses.some((status) => status === 'failed')) {
    return { status: 'retry' };
  }
  if (installationStatuses.some((status) => status !== 'installed')) {
    return { status: 'preparing' };
  }
  return { status: 'owned', source };
}

export function fallbackCommerceState(
  target: CommerceTarget,
): CommerceProductState {
  if (target.access === 'free') {
    return { status: 'owned', source: 'included' };
  }

  switch (target.installationStatus) {
    case 'installed':
      return { status: 'owned', source: 'purchase' };
    case 'pending':
      return { status: 'preparing' };
    case 'failed':
      return { status: 'retry' };
    default:
      return { status: 'unavailable', reason: 'not_configured' };
  }
}

export function commercePresentation(
  state: CommerceProductState,
  target: CommerceTarget,
  storeName = 'App Store',
): CommercePresentation {
  const item = target.kind === 'deck' ? 'deck' : 'bundle';

  switch (state.status) {
    case 'loading':
      return {
        action: 'none',
        busy: true,
        buttonLabel: 'CHECKING…',
        copy: `Checking ${storeName} for current availability and pricing.`,
        title: 'Checking availability',
        tone: 'muted',
      };
    case 'unavailable':
      return state.reason === 'not_configured' || state.reason === 'product_unavailable'
        ? {
            action: 'none',
            busy: false,
            buttonLabel: 'NOT AVAILABLE',
            copy: `This ${item} isn’t available to buy right now. Please check back later.`,
            title: 'Purchase unavailable',
            tone: 'muted',
          }
        : {
            action: 'retry',
            busy: false,
            buttonLabel: 'TRY AGAIN',
            copy: 'Purchases are temporarily unavailable. Please try again.',
            title: state.reason === 'service_unavailable' ? 'Purchases unavailable' : 'Store unavailable',
            tone: 'warning',
          };
    case 'offline':
      return {
        action: 'retry',
        busy: false,
        buttonLabel: 'TRY AGAIN',
        copy: 'Purchases are unavailable while this device is disconnected.',
        title: 'No connection',
        tone: 'warning',
      };
    case 'available':
      return {
        action: state.blocked ? 'none' : 'purchase',
        busy: false,
        buttonLabel: `BUY • ${state.localizedPrice}`,
        copy: state.errorMessage ?? `${storeName} will confirm the purchase and final localized price.`,
        title: state.errorMessage ? 'Purchase could not start' : `Purchase ${target.title}`,
        tone: 'primary',
      };
    case 'purchasing':
      return {
        action: 'none',
        busy: true,
        buttonLabel: state.waitingForStore ? `WAITING FOR ${storeName.toUpperCase()}…` : 'PURCHASING…',
        copy: state.waitingForStore
          ? `${storeName} is taking longer than usual. Keep this screen open; the purchase prompt may still appear.`
          : `Finish or cancel the purchase in the ${storeName} prompt.`,
        title: state.waitingForStore ? `Waiting for ${storeName}` : 'Purchase in progress',
        tone: 'primary',
      };
    case 'pending':
      return {
        action: 'none',
        busy: true,
        buttonLabel: 'PENDING APPROVAL',
        copy: `${storeName} is waiting for approval. This screen will update when the purchase completes.`,
        title: 'Purchase pending',
        tone: 'warning',
      };
    case 'verifying':
      return {
        action: 'none',
        busy: true,
        buttonLabel: 'VERIFYING…',
        copy: 'Confirming the completed store transaction securely.',
        title: 'Verifying purchase',
        tone: 'primary',
      };
    case 'preparing': {
      const percent =
        state.progress === undefined
          ? null
          : Math.round(Math.max(0, Math.min(1, state.progress)) * 100);
      return {
        action: 'none',
        busy: true,
        buttonLabel: percent === null ? 'PREPARING…' : `PREPARING • ${percent}%`,
        copy: `Purchase confirmed. Preparing this ${item} for offline play.`,
        title: 'Preparing your content',
        tone: 'primary',
      };
    }
    case 'retry':
      return {
        action: 'retry',
        busy: false,
        buttonLabel: 'TRY AGAIN',
        copy:
          state.message ??
          `Your purchase went through, but we couldn’t finish downloading this ${item}. Tap Try Again to finish.`,
        title: 'Download didn’t finish',
        tone: 'warning',
      };
    case 'owned':
      return {
        action: 'none',
        busy: false,
        buttonLabel:
          state.source === 'included'
            ? 'IN MY DECKS'
            : state.source === 'all_access'
              ? 'ALL DECKS UNLOCKED'
            : state.source === 'bundle'
              ? 'OWNED IN A BUNDLE'
              : 'OWNED',
        copy:
          state.source === 'included'
            ? `This ${item} is included with WHATZ IT? and available offline.`
            : `This ${item} is installed and ready for offline play.`,
        title: state.source === 'included' ? 'Included with WHATZ IT?' : 'Ready to play',
        tone: 'success',
      };
  }
}
