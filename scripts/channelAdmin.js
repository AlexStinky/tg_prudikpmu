const { userDBService } = require('../services/db');
const { sender } = require('../services/sender');
const messages = require('./messages');

const CHANNEL_ID = process.env.CHANNEL_ID;
const MEMBER_STATUSES = new Set(['creator', 'administrator', 'member']);
let sending = false;

function activeAccess() {
    return {
        subscriptionStatus: 'active',
        $or: [{ subscriptionExpiresAt: null }, { subscriptionExpiresAt: { $gt: new Date() } }]
    };
}

async function notifyMissingChannelMembers(ctx) {
    if (!CHANNEL_ID) {
        await ctx.reply('Укажите CHANNEL_ID в настройках бота.');
        return;
    }
    if (sending) {
        await ctx.reply('Рассылка уже идёт. Дождитесь отчёта.');
        return;
    }

    sending = true;
    try {
        const bot = await ctx.telegram.getMe();
        const permissions = await sender.getChatMember(CHANNEL_ID, bot.id);
        if (permissions?.status !== 'creator' && !(permissions?.status === 'administrator' && permissions.can_invite_users)) {
            await ctx.reply('Для рассылки боту нужны права администратора канала и право приглашать пользователей.');
            return;
        }

        const users = await userDBService.getAll(activeAccess());
        await ctx.reply(`Проверяю членство в канале. Пользователей с активным доступом: ${users.length}.`);
        const result = { sent: 0, members: 0, expired: 0, failed: 0 };

        for (const user of users) {
            let inviteLink = null;
            try {
                const member = await sender.getChatMember(CHANNEL_ID, user.chat_id);
                if (MEMBER_STATUSES.has(member?.status) || (member?.status === 'restricted' && member.is_member === true)) {
                    result.members++;
                    continue;
                }
                const banned = member?.status === 'kicked';
                const absent = banned || member?.status === 'left' || (member?.status === 'restricted' && member.is_member === false);
                if (!absent) {
                    result.failed++;
                    continue;
                }

                const current = await userDBService.get({ _id: user._id, ...activeAccess() });
                if (!current) {
                    result.expired++;
                    continue;
                }
                if (!banned) {
                    inviteLink = await sender.getInviteLink(CHANNEL_ID);
                    if (!inviteLink) {
                        result.failed++;
                        continue;
                    }
                }

                const sent = await sender.enqueue({
                    chat_id: current.chat_id,
                    message: messages.channelAccessReminder(current.lang || 'ru', inviteLink)
                });
                if (sent) {
                    result.sent++;
                    continue;
                }
                result.failed++;
            } catch (error) {
                result.failed++;
                console.error('[Channel notification]', user.chat_id, error.message);
            }
            if (inviteLink) await sender.revokeInviteLink(CHANNEL_ID, inviteLink);
        }

        await ctx.reply(`Отправлено: ${result.sent}. Уже в канале: ${result.members}. ` +
            `Доступ закончился или был отозван: ${result.expired}. Ошибок проверки или отправки: ${result.failed}.`);
    } catch (error) {
        console.error('[Channel notifications]', error.message);
        await ctx.reply('Не удалось завершить рассылку. Подробности в журнале бота.');
    } finally {
        sending = false;
    }
}

module.exports = { notifyMissingChannelMembers };
