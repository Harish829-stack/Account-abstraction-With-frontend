// Chains are enabled per service via .env; tests enable two so both paths are exercised.
process.env.ENABLED_CHAIN_IDS = process.env.ENABLED_CHAIN_IDS || "421614,84532";
