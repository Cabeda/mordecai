/**
 * Mordecai's own factory.yaml names no owner; the FACTORY_OWNER variable supplies it. A test that loads that
 * configuration in this process (or in a child that inherits the environment) imports this file first.
 */
export const OWNER = "owner";
process.env.FACTORY_OWNER = OWNER;
