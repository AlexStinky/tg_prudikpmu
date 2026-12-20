const Stripe = require('stripe');
const { userDBService } = require('./db');

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const stripe = STRIPE_SECRET_KEY ? new Stripe(STRIPE_SECRET_KEY) : null;
const ONE_TIME_PRICE_ID = 'price_1UoUENI6NTcwZaBtLjRPWq2q';
const RECURRING_PRICE_ID = 'price_1UWGobI6NTcwZaBtna532tRR';
const RECURRING_SOURCE = 'telegram_opt_in';
const ENDED_STATUSES = new Set(['canceled', 'incomplete_expired']);

function invoiceSubscriptionId(invoice) {
    return invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
}

class StripeService {
    /**
     * Создание Checkout-сессии с выбранным способом оплаты.
     */
    async createCheckoutSession(user, mode = 'payment') {
        if (!stripe) {
            throw new Error('STRIPE_SECRET_KEY is not configured in .env');
        }

        const priceId = mode === 'subscription' ? RECURRING_PRICE_ID : ONE_TIME_PRICE_ID;

        const successUrl = process.env.STRIPE_SUCCESS_URL || 'https://t.me';
        const cancelUrl = process.env.STRIPE_CANCEL_URL || 'https://t.me';

        const sessionPayload = {
            line_items: [
                {
                    price: priceId,
                    quantity: 1,
                },
            ],
            mode,
            success_url: `${successUrl}?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: cancelUrl,
            client_reference_id: String(user.chat_id),
            metadata: {
                chat_id: String(user.chat_id),
                username: user.username || ''
            }
        };

        if (mode === 'subscription') {
            sessionPayload.metadata.source = RECURRING_SOURCE;
            sessionPayload.subscription_data = { metadata: sessionPayload.metadata };
            if (user.stripeCustomerId) sessionPayload.customer = user.stripeCustomerId;

            const prepaidUntil = user.subscriptionStatus === 'active' && new Date(user.subscriptionExpiresAt).getTime();
            const remaining = prepaidUntil - Date.now();
            if (remaining >= 49 * 60 * 60 * 1000) {
                sessionPayload.subscription_data.trial_end = Math.ceil(prepaidUntil / 1000);
            } else if (remaining > 0) {
                sessionPayload.subscription_data.billing_cycle_anchor = Math.ceil(prepaidUntil / 1000);
                sessionPayload.subscription_data.proration_behavior = 'none';
            }
        }

        return stripe.checkout.sessions.create(sessionPayload);
    }

    async getRenewalLink(user, includeEnded = false) {
        if (!user.stripeSubscriptionId && !user.stripeRecurringCheckoutId) return null;
        if (!stripe) throw new Error('Stripe is not configured');

        let subscriptionId = user.stripeSubscriptionId;
        if (user.stripeRecurringCheckoutId) {
            const session = await stripe.checkout.sessions.retrieve(user.stripeRecurringCheckoutId);
            if (session.subscription) subscriptionId = session.subscription;
        }
        if (!subscriptionId) return null;

        const subscription = await this.getSubscription(subscriptionId);
        if (!includeEnded && ENDED_STATUSES.has(subscription.status)) return null;

        const invoice = subscription.latest_invoice;
        if (invoice?.status === 'open' && invoice.hosted_invoice_url) {
            return { url: invoice.hosted_invoice_url, invoice: true };
        }
        return { url: await this.createPortalSession(subscription.customer, process.env.STRIPE_SUCCESS_URL) };
    }

    async getSubscription(subscriptionId) {
        return stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] });
    }

    async startRecurringCheckout(user) {
        const existing = await this.getRenewalLink(user);
        if (existing) return { billing: existing };

        if (user.stripeRecurringCheckoutId) {
            const pending = await stripe.checkout.sessions.retrieve(user.stripeRecurringCheckoutId);
            if (pending.status === 'open') return { url: pending.url };
        }

        const session = await this.createCheckoutSession(user, 'subscription');
        const saved = await userDBService.update({
            _id: user._id,
            stripeRecurringCheckoutId: user.stripeRecurringCheckoutId ?? null,
            stripeSubscriptionId: user.stripeSubscriptionId ?? null
        }, { stripeRecurringCheckoutId: session.id }, 'after');
        if (saved) return { url: session.url };

        // A concurrent request won. Only the saved Checkout URL is shown to the user.
        await stripe.checkout.sessions.expire(session.id);
        const current = await userDBService.get({ _id: user._id });
        if (!current) throw new Error('Telegram user not found');
        return this.startRecurringCheckout(current);
    }

    /**
     * Создание клиентского портала Stripe для управления подпиской/отмены
     */
    async createPortalSession(customerId, returnUrl) {
        if (!stripe) throw new Error('Stripe is not configured');
        const portalSession = await stripe.billingPortal.sessions.create({
            customer: customerId,
            return_url: returnUrl || 'https://t.me',
        });
        return portalSession.url;
    }
}

const stripeService = new StripeService();

module.exports = {
    stripeService,
    stripe,
    RECURRING_SOURCE,
    invoiceSubscriptionId
};

