import { SlashCommandBuilder } from 'discord.js';
import { replyUserError, ErrorTypes } from '../../utils/errorHandler.js';

import membercountShow from './modules/membercount_show.js';

export default {
    data: new SlashCommandBuilder()
        .setName('membercount')
        .setDescription('Member count commands')
        .addSubcommand(subcommand =>
            subcommand
                .setName('show')
                .setDescription('Show the member count and number of bots')
        ),

    async execute(interaction, config, client) {
        const subcommand = interaction.options.getSubcommand();

        switch (subcommand) {
            case 'show':
                return await membercountShow.execute(interaction, config, client);
            default:
                return await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Unknown subcommand' });
        }
    }
};
