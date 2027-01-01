import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags, AttachmentBuilder,
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { logger } from '../../utils/logger.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { saveGiveaway } from '../../utils/giveaways.js';
import { 
    parseDuration, 
    validatePrize, 
    validateWinnerCount,
    createGiveawayEmbed, 
    createGiveawayButtons 
} from '../../services/giveawayService.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

import { botConfig } from '../../config/bot.js';

const GIVEAWAY_MIN_WINNERS = botConfig.giveaways?.minimumWinners ?? 1;
const GIVEAWAY_MAX_WINNERS = botConfig.giveaways?.maximumWinners ?? 10;

export default {
    data: new SlashCommandBuilder()
        .setName("gcreate")
        .setDescription("Starts a new giveaway in a specified channel.")
        .addStringOption((option) =>
            option
                .setName("duration")
                .setDescription(
                    "How long the giveaway should last (e.g., 1h, 30m, 5d).",
                )
                .setRequired(true),
        )
        .addIntegerOption((option) =>
            option
                .setName("winners")
                .setDescription("The number of winners to pick.")
                .setMinValue(GIVEAWAY_MIN_WINNERS)
                .setMaxValue(GIVEAWAY_MAX_WINNERS)
                .setRequired(true),
        )
        .addStringOption((option) =>
            option
                .setName("prize")
                .setDescription("The prize being given away.")
                .setRequired(true),
        )
        .addAttachmentOption((option) =>
            option
                .setName("image")
                .setDescription("The image of the prize being given away.")
                .setRequired(false),
        )
        .addChannelOption((option) =>
            option
                .setName("channel")
                .setDescription("The channel to send the giveaway to (defaults to current channel).")
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(false),
        )
        .addUserOption((option) =>
            option
                .setName("host")
                .setDescription("Who is hosting the giveaway (defaults to you).")
                .setRequired(false),
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),

    async execute(interaction) {
        // Defer up front: sending the giveaway message + DB write can exceed the 3s window
        await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });

        if (!interaction.inGuild()) {
            throw new TitanBotError(
                'Giveaway command used outside guild',
                ErrorTypes.VALIDATION,
                'This command can only be used in a server.',
                { userId: interaction.user.id }
            );
        }

        if (!interaction.member.permissions.has(PermissionFlagsBits.ManageGuild)) {
            throw new TitanBotError(
                'User lacks ManageGuild permission',
                ErrorTypes.PERMISSION,
                "You need the 'Manage Server' permission to start a giveaway.",
                { userId: interaction.user.id, guildId: interaction.guildId }
            );
        }

        logger.info(`Giveaway creation started by ${interaction.user.tag} in guild ${interaction.guildId}`);

        let durationString = interaction.options.getString("duration");
        let winnerCount = interaction.options.getInteger("winners");
        let prizeName = validatePrize(interaction.options.getString("prize"));
        const attachment = interaction.options.getAttachment("image");
        const targetChannel = interaction.options.getChannel("channel") || interaction.channel;
        const host = interaction.options.getUser("host") || interaction.user;

        let durationMs = parseDuration(durationString);
        validateWinnerCount(winnerCount);

        if (attachment && !attachment.contentType?.startsWith("image/")) {
            throw new TitanBotError(
                'Attachment is not an image',
                ErrorTypes.VALIDATION,
                'The attached file must be an image.',
                { userId: interaction.user.id }
            );
        }

        if (!targetChannel.isTextBased()) {
            throw new TitanBotError(
                'Target channel is not text-based',
                ErrorTypes.VALIDATION,
                'The channel must be a text channel.',
                { channelId: targetChannel.id, channelType: targetChannel.type }
            );
        }

        const buildData = () => {
            const now = Date.now();
            return {
                messageId: "placeholder",
                channelId: targetChannel.id,
                guildId: interaction.guildId,
                prize: prizeName,
                image: null,
                hostId: host.id,
                endTime: now + durationMs,
                endsAt: now + durationMs,
                winnerCount: winnerCount,
                participants: [],
                isEnded: false,
                ended: false,
                createdAt: new Date(now).toISOString()
            };
        };

        // Builds the embed and re-attaches the image
        const buildMessage = (data) => {
            const embed = createGiveawayEmbed(data, "active");
            const files = [];
            if (attachment) {
                const extension = attachment.name.split('.').pop().toLowerCase();
                const fileName = `prize.${extension}`;
                files.push(new AttachmentBuilder(attachment.url, { name: fileName }));
                embed.setImage(`attachment://${fileName}`);
            }
            return { embeds: [embed], files };
        };

        const button = (id, label, emoji, style) =>
            new ButtonBuilder().setCustomId(id).setLabel(label).setEmoji(emoji).setStyle(style);

        const expiresAt = Math.floor(Date.now() / 1000) + 14 * 60;

        const buildPreview = () => ({
            content: `⚠️ Review your giveaway and **click "Start" to start this giveaway**! This message expires <t:${expiresAt}:R>! ⚠️`,
            ...buildMessage(buildData()),
            attachments: [],
            components: [
                new ActionRowBuilder().addComponents(
                    button('gp_edit', 'Edit', '🔧', ButtonStyle.Primary),
                    button('gp_start', 'Start', '▶️', ButtonStyle.Success),
                ),
                new ActionRowBuilder().addComponents(
                    button('gp_cancel', 'Cancel', '✖️', ButtonStyle.Danger),
                ),
            ],
        });

        const closePreview = (content) => ({ content, embeds: [], components: [], attachments: [] });

        const startGiveaway = async () => {
            const initialGiveawayData = buildData();

            const giveawayMessage = await targetChannel.send({
                content: "🎉 **NEW GIVEAWAY** 🎉",
                ...buildMessage(initialGiveawayData),
                components: [createGiveawayButtons(false)],
            });

            initialGiveawayData.messageId = giveawayMessage.id;
            // Save the posted image URL so later embed updates can show it again
            initialGiveawayData.image = giveawayMessage.embeds[0]?.image?.url ?? null;
            const saved = await saveGiveaway(
                interaction.client,
                interaction.guildId,
                initialGiveawayData,
            );

            if (!saved) {
                logger.warn(`Failed to save giveaway to database: ${giveawayMessage.id}`);
            }

            try {
                await logEvent({
                    client: interaction.client,
                    guildId: interaction.guildId,
                    eventType: EVENT_TYPES.GIVEAWAY_CREATE,
                    data: {
                        description: `Giveaway created: ${prizeName}`,
                        channelId: targetChannel.id,
                        userId: interaction.user.id,
                        image: initialGiveawayData.image,
                        fields: [
                            {
                                name: 'Prize',
                                value: prizeName,
                                inline: true
                            },
                            {
                                name: 'Winners',
                                value: winnerCount.toString(),
                                inline: true
                            },
                            {
                                name: 'Duration',
                                value: durationString,
                                inline: true
                            },
                            {
                                name: 'Channel',
                                value: targetChannel.toString(),
                                inline: true
                            }
                        ]
                    }
                });
            } catch (logError) {
                logger.debug('Error logging giveaway creation event:', logError);
            }

            logger.info(`Giveaway created successfully: ${giveawayMessage.id} in ${targetChannel.name}`);
        };

        const editGiveaway = async (i) => {
            const modalId = `gp_modal_${i.id}`;
            const input = (id, label, value) => new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId(id)
                    .setLabel(label)
                    .setStyle(TextInputStyle.Short)
                    .setValue(value)
                    .setRequired(true),
            );

            await i.showModal(new ModalBuilder()
                .setCustomId(modalId)
                .setTitle('Edit Giveaway')
                .addComponents(
                    input('prize', 'Prize', prizeName),
                    input('winners', 'Number of winners', String(winnerCount)),
                    input('duration', 'Duration (e.g. 30m, 1h, 5d)', durationString),
                ));

            const submit = await i.awaitModalSubmit({
                filter: (m) => m.customId === modalId,
                time: 5 * 60 * 1000
            }).catch(() => null);
            if (!submit) return;

            try {
                const newPrize = validatePrize(submit.fields.getTextInputValue('prize'));
                const newWinnerCount = Number(submit.fields.getTextInputValue('winners').trim());
                validateWinnerCount(newWinnerCount);
                const newDuration = submit.fields.getTextInputValue('duration').trim();
                const newDurationMs = parseDuration(newDuration);

                prizeName = newPrize;
                winnerCount = newWinnerCount;
                durationString = newDuration;
                durationMs = newDurationMs;
            } catch (error) {
                await submit.reply({
                    content: error.userMessage ?? 'Invalid value. Check the prize, winners and duration.',
                    flags: MessageFlags.Ephemeral
                });
                return;
            }

            await submit.deferUpdate();
            await interaction.editReply(buildPreview());
        };

        await interaction.editReply(buildPreview());
        const preview = await interaction.fetchReply();
        const collector = preview.createMessageComponentCollector({ time: 14 * 60 * 1000 });
        let finished = false;

        collector.on('collect', async (i) => {
            try {
                if (finished) return await i.deferUpdate();

                if (i.customId === 'gp_edit') {
                    await editGiveaway(i);
                } else if (i.customId === 'gp_cancel') {
                    finished = true;
                    collector.stop('done');
                    await i.update(closePreview('Giveaway cancelled.'));
                } else if (i.customId === 'gp_start') {
                    finished = true;
                    collector.stop('done');
                    await i.deferUpdate();
                    await startGiveaway();
                    await interaction.editReply(closePreview(`🎉 Giveaway for **${prizeName}** started in ${targetChannel}!`));
                }
            } catch (error) {
                logger.error('Error in giveaway preview:', error);
                await interaction.editReply(
                    closePreview('Something went wrong. Check that the bot can send messages and files in that channel, then try again.'),
                ).catch(() => {});
            }
        });

        collector.on('end', async (_, reason) => {
            if (reason === 'done' || finished) return;
            finished = true;
            await interaction.editReply(closePreview('This preview expired. Run `/gcreate` again.')).catch(() => {});
        });
    },
};
enter
