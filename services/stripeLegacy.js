const { stripe } = require('./stripe');

const RENEWING_STATUSES = new Set(['active', 'trialing', 'past_due', 'unpaid']);
const SUBSCRIPTION_INVOICE_REASONS = new Set(['subscription_create', 'subscription_cycle', 'subscription']);

async function* listLegacySubscriptions(priceId) {
    const subscriptions = stripe.subscriptions.list({
        price: priceId,
        status: 'all',
        collection_method: 'charge_automatically',
        limit: 100
    });

    for await (const subscription of subscriptions) {
        const { items, metadata } = subscription;
        if (/^\d+$/.test(metadata?.chat_id || '') && !items.has_more &&
            items.data.length === 1 && items.data[0].price.id === priceId) {
            yield subscription;
        }
    }
}

function canStopRenewal(subscription) {
    const periodEnd = subscription.items.data[0].current_period_end;
    return RENEWING_STATUSES.has(subscription.status) && !subscription.cancel_at_period_end &&
        (!subscription.cancel_at || subscription.cancel_at > periodEnd);
}

async function planStopRenewals(priceId) {
    const subscriptions = [];
    for await (const subscription of listLegacySubscriptions(priceId)) {
        if (canStopRenewal(subscription)) subscriptions.push(subscription);
    }
    return subscriptions;
}

async function stopRenewals(priceId, subscriptionIds) {
    // Recheck the price and current state before updating only the confirmed subscriptions.
    const confirmedIds = new Set(subscriptionIds);
    const candidates = (await planStopRenewals(priceId)).filter(({ id }) => confirmedIds.has(id));
    const result = { scheduled: 0, skipped: confirmedIds.size - candidates.length, failed: [] };

    for (const { id } of candidates) {
        try {
            const updated = await stripe.subscriptions.update(id, {
                cancel_at_period_end: true,
                proration_behavior: 'none'
            });
            if (updated.cancel_at_period_end) result.scheduled++;
            else result.failed.push(id);
        } catch (error) {
            result.failed.push(id);
            console.error('[Stripe stop renewals]', id, error.type || error.name, error.code || '');
        }
    }

    return result;
}

function isStripePayment(payment) {
    return payment.status === 'paid' && payment.amount_paid > 0 &&
        ['payment_intent', 'charge'].includes(payment.payment.type);
}

async function hasStripePayment(invoice) {
    if (invoice.payments?.data.some(isStripePayment)) return true;
    if (invoice.payments && !invoice.payments.has_more) return false;

    for await (const payment of stripe.invoicePayments.list({ invoice: invoice.id, status: 'paid', limit: 100 })) {
        if (isStripePayment(payment)) return true;
    }
    return false;
}

async function listRepeatPayments(priceId) {
    const report = [];
    for await (const subscription of listLegacySubscriptions(priceId)) {
        const invoices = stripe.invoices.list({
            subscription: subscription.id,
            status: 'paid',
            expand: ['data.payments'],
            limit: 100
        });
        const paidInvoices = [];
        for await (const invoice of invoices) {
            if (invoice.amount_paid > 0 && SUBSCRIPTION_INVOICE_REASONS.has(invoice.billing_reason) &&
                await hasStripePayment(invoice)) {
                paidInvoices.push({ id: invoice.id, paidAt: invoice.status_transitions.paid_at ?? invoice.created });
            }
        }

        if (paidInvoices.length >= 2) {
            paidInvoices.sort((a, b) => a.paidAt - b.paidAt);
            report.push({ subscription, payments: paidInvoices.length, secondInvoice: paidInvoices[1] });
        }
    }
    return report.sort((a, b) => b.secondInvoice.paidAt - a.secondInvoice.paidAt);
}

module.exports = { planStopRenewals, stopRenewals, listRepeatPayments };
