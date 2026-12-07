/**
 * Abstract broker adapter interface.
 * Implement this interface to connect a live broker (e.g. Shioaji, Fugle)
 * in place of PaperBroker without changing the server, dashboard, or CLI.
 */
export class BrokerAdapter {
  get name() {
    return 'abstract';
  }

  async placeOrder(_params) {
    throw new Error('Not implemented');
  }

  async cancelOrder(_orderId, _source) {
    throw new Error('Not implemented');
  }

  async onTick(_quotesMap) {
    return [];
  }

  getPortfolioSummary(_quotesMap) {
    throw new Error('Not implemented');
  }
}
