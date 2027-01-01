import { SlashCommandBuilder, PermissionFlagsBits, ChannelType, MessageFlags, AttachmentBuilder, ButtonStyle } from 'discord.js';
import { successEmbed } from '../../utils/embeds.js';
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

        const durationString = interaction.options.getString("duration");
        const winnerCount = interaction.options.getInteger("winners");
        const prize = interaction.options.getString("prize");
        const attachment = interaction.options.getAttachment("image");
        const targetChannel = interaction.options.getChannel("channel") || interaction.channel;

        const durationMs = parseDuration(durationString);
        validateWinnerCount(winnerCount);
        const prizeName = validatePrize(prize);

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

        const endTime = Date.now() + durationMs;

        const initialGiveawayData = {
            messageId: "placeholder",
            channelId: targetChannel.id,
            guildId: interaction.guildId,
            prize: prizeName,
            image: null,
            hostId: interaction.user.id,
            endTime: endTime,
            endsAt: endTime,
            winnerCount: winnerCount,
            participants: [],
            isEnded: false,
            ended: false,
            createdAt: new Date().toISOString()
        };

        const embed = createGiveawayEmbed(initialGiveawayData, "active");
        const row = createGiveawayButtons(false);

        // Keep only Enter and Participants. Button IDs stay the same so clicks still work
        const nameOf = (button) => `${button.data.custom_id} ${button.data.label ?? ""}`.toLowerCase();
        const buttons = row.components.filter(
            (button) => !/(^|[\s_:-])end($|[\s_:-])/.test(nameOf(button)),
        );
        for (const button of buttons) {
            const name = nameOf(button);
            if (/join|enter/.test(name)) {
                button.setEmoji("🎉").setLabel("0").setStyle(ButtonStyle.Primary);
            } else if (/participant|view/.test(name)) {
                button.setEmoji("👥").setLabel("Participants").setStyle(ButtonStyle.Secondary);
            }
        }
        row.setComponents(buttons);

        // Turn the duration into readable text, e.g. "1 day" or "2 hours 30 minutes"
        let remaining = Math.floor(durationMs / 1000);
        const durationParts = [];
        for (const [unit, seconds] of [["day", 86400], ["hour", 3600], ["minute", 60], ["second", 1]]) {
            const amount = Math.floor(remaining / seconds);
            remaining %= seconds;
            if (amount) durationParts.push(`${amount} ${unit}${amount > 1 ? "s" : ""}`);
        }

        // Remove any old text fields so only the new text shows
        embed.setFields([]);

        embed.setDescription([
            "Click 🎉 button to enter!",
            `Winners: **${winnerCount}**`,
            `Hosted by: <@${interaction.user.id}>`,
            `Duration: **${durationParts.join(" ")}**`,
        ].join("\n"));

        // Re-upload the image with the message so the link does not break
        const files = [];
        if (attachment) {
            const extension = attachment.name.split('.').pop().toLowerCase();
            const fileName = `prize.${extension}`;
            files.push(new AttachmentBuilder(attachment.url, { name: fileName }));
            embed.setImage(`attachment://${fileName}`);
        }

        const giveawayMessage = await targetChannel.send({
            content: "🎉 **NEW GIVEAWAY** 🎉",
            embeds: [embed],
            components: [row],
            files,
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

        await InteractionHelper.safeReply(interaction, {
            embeds: [
                successEmbed(
                    `Giveaway Started! 🎉`,
                    `A new giveaway for **${prizeName}** has been started in ${targetChannel} and will end in **${durationString}**.`,
                ),
            ],
            flags: MessageFlags.Ephemeral,
        });
    },
};
