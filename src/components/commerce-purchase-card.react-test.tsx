import { render, screen } from '@testing-library/react-native';

import { CommercePurchaseCard } from './commerce-purchase-card';
import type { CommerceProductState, CommerceTarget } from '@/storefront/commerce-state';

const target: CommerceTarget = { access: 'paid', id: 'deck-1', kind: 'deck', title: 'Deck One' };

function card(state: CommerceProductState) {
  return <CommercePurchaseCard state={state} target={target} onPurchase={jest.fn()} purchaseLabel="BUY DECK • $1.99" />;
}

it('shows one stable spinner through every active purchase phase and then the outcome', () => {
  const view = render(card({ status: 'available', localizedPrice: '$1.99' }));
  expect(screen.getByRole('button')).toHaveTextContent('BUY DECK • $1.99');

  for (const state of [
    { status: 'purchasing', localizedPrice: '$1.99' },
    { status: 'purchasing', localizedPrice: '$1.99', waitingForStore: true },
    { status: 'verifying' },
    { status: 'preparing', progress: 0.4 },
  ] satisfies CommerceProductState[]) {
    view.rerender(card(state));
    expect(screen.getByRole('button')).toBeDisabled();
    expect(screen.getByTestId('purchase-spinner')).toBeTruthy();
    expect(screen.getByRole('button')).not.toHaveTextContent(/BUY|VERIFYING|PREPARING|WAITING/);
  }

  view.rerender(card({ status: 'pending' }));
  expect(screen.getByRole('button')).toHaveTextContent('PENDING APPROVAL');
  expect(screen.queryByTestId('purchase-spinner')).toBeNull();

  view.rerender(card({ status: 'owned', source: 'purchase' }));
  expect(screen.getByRole('button')).toHaveTextContent('OWNED');
});

it('keeps another item visually buyable but disabled during a purchase', () => {
  render(card({ status: 'available', localizedPrice: '$1.99', blocked: true }));
  expect(screen.getByRole('button')).toBeDisabled();
  expect(screen.getByRole('button')).toHaveTextContent('BUY DECK • $1.99');
  expect(screen.queryByTestId('purchase-spinner')).toBeNull();
});

it('restores the buy button with a store error message before payment', () => {
  render(card({ status: 'available', localizedPrice: '$1.99', errorMessage: 'The store could not start your purchase. Please try again.' }));
  expect(screen.getByRole('button')).toBeEnabled();
  expect(screen.getByRole('button')).toHaveTextContent('BUY DECK • $1.99');
  expect(screen.getByText(/store could not start your purchase/i)).toBeTruthy();
});

it('replaces a bundle offer and target title with the same spinner', () => {
  const bundle: CommerceTarget = { ...target, kind: 'bundle', title: 'Party Bundle' };
  const props = {
    target: bundle,
    onPurchase: jest.fn(),
    comparisonPrice: '$5.99',
    purchaseHint: 'Bundle discount',
    purchaseLabel: 'BUY BUNDLE • $3.99',
    showTargetTitle: true,
  };
  const view = render(<CommercePurchaseCard {...props} state={{ status: 'available', localizedPrice: '$3.99' }} />);
  expect(screen.getByRole('button')).toHaveTextContent(/\$5\.99/);
  view.rerender(<CommercePurchaseCard {...props} state={{ status: 'purchasing', localizedPrice: '$3.99' }} />);
  expect(screen.getByTestId('purchase-spinner')).toBeTruthy();
  expect(screen.getByText('Bundle discount')).toBeTruthy();
  expect(screen.getByRole('button')).not.toHaveTextContent(/BUY|\$|Party Bundle/);
});
