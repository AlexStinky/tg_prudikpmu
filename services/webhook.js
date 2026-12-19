const express = require('express');
const { stripe } = require('./stripe');
const { subscriptionService } = require('./subscription');
const { userDBService } = require('./db');

const app = express();

const WEBHOOK_PORT = process.env.WEBHOOK_PORT || 3000;
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

function subscriptionPeriodEnd(subscription) {
    const end = subscription.current_period_end ?? subscription.items?.data[0]?.current_period_end;
    return Number.isFinite(end) ? new Date(end * 1000) : null;
}

app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
    if (!stripe || !STRIPE_WEBHOOK_SECRET) {
        return res.status(503).send('Stripe webhook is not configured');
    }

    const sig = req.headers['stripe-signature'];
    let event;

    try {
        event = stripe.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
    } catch (err) {
        console.error(`[Stripe Webhook] Verification error: ${err.message}`);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    try {
        switch (event.type) {
            case 'checkout.session.completed':
            case 'checkout.session.async_payment_succeeded': {
                const session = event.data.object;
                const chatId = session.metadata?.chat_id;
                if (!chatId || session.client_reference_id !== chatId || session.payment_status !== 'paid') break;

                if (session.mode === 'payment') {
                    await subscriptionService.applyCheckoutPayment({
                        chat_id: chatId,
                        checkoutSessionId: session.id,
                        stripeCustomerId: session.customer
                    });
                } else if (session.mode === 'subscription' && session.subscription) {
                    // Ранее созданные Checkout-сессии могут завершиться после обновления бота.
                    const subscription = await stripe.subscriptions.retrieve(session.subscription);
                    await subscriptionService.activateSubscription({
                        chat_id: chatId,
                        stripeCustomerId: session.customer,
                        stripeSubscriptionId: subscription.id,
                        expiresAt: subscriptionPeriodEnd(subscription)
                    });
                }
                break;
            }

            case 'customer.subscription.updated': {
                const sub = event.data.object;
                const user = await userDBService.get({ stripeSubscriptionId: sub.id });

                if (user) {
                    const expiresAt = subscriptionPeriodEnd(sub);
                    if (sub.status === 'active' && expiresAt && sub.cancel_at_period_end) {
                        // Планирование отмены не является новой оплатой.
                        await userDBService.update({
                            _id: user._id,
                            stripeSubscriptionId: sub.id,
                            subscriptionStatus: 'active',
                            subscriptionExpiresAt: { $ne: null }
                        }, { $max: { subscriptionExpiresAt: expiresAt } });
                    } else if (sub.status === 'active' && expiresAt &&
                        (user.subscriptionStatus !== 'active' || (user.subscriptionExpiresAt && user.subscriptionExpiresAt < expiresAt))) {
                        await subscriptionService.activateSubscription({
                            chat_id: user.chat_id,
                            stripeCustomerId: sub.customer,
                            stripeSubscriptionId: sub.id,
                            expiresAt
                        });
                    } else if (sub.status === 'past_due' || sub.status === 'unpaid') {
                        await userDBService.update({ _id: user._id, stripeSubscriptionId: sub.id }, {
                            subscriptionStatus: 'past_due'
                        });
                    }
                }
                break;
            }

            /*case 'customer.subscription.deleted': {
                const sub = event.data.object;
                if (sub.cancel_at_period_end) {
                    // У пользователя мог остаться отдельно выданный доступ после окончания подписки.
                    await userDBService.update({
                        stripeSubscriptionId: sub.id,
                        subscriptionStatus: 'active',
                        $or: [{ subscriptionExpiresAt: null }, { subscriptionExpiresAt: { $gt: new Date() } }]
                    }, { stripeSubscriptionId: null });
                }
                const user = await userDBService.update({
                    stripeSubscriptionId: sub.id,
                    subscriptionStatus: { $in: ['active', 'past_due', 'canceled'] }
                }, { subscriptionStatus: 'canceled' }, 'after');

                if (user) {
                    await subscriptionService.kickUser(user);
                }
                break;
            }*/

            case 'invoice.payment_failed': {
                const invoice = event.data.object;
                const subscriptionId = invoice.subscription ?? invoice.parent?.subscription_details?.subscription;
                if (!subscriptionId) break;

                await userDBService.update({ stripeSubscriptionId: subscriptionId }, { subscriptionStatus: 'past_due' });
                break;
            }

            default:
                // Необработанное событие
                break;
        }

        res.json({ received: true });
    } catch (err) {
        console.error('[Stripe Webhook Handler] Error processing event:', err);
        res.status(500).send('Internal Server Error');
    }
});

function startWebhookServer() {
    return new Promise((resolve) => {
        app.listen(WEBHOOK_PORT, () => {
            console.log(`[Stripe Webhook] Server listening on port ${WEBHOOK_PORT}`);
            resolve(app);
        });
    });
}

module.exports = {
    startWebhookServer
};

