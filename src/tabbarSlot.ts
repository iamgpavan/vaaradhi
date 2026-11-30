import { createContext, useContext } from "react";

/**
 * A spot at the end of the connection's tab bar where the active tab's view
 * can render its own view switcher (via a portal), so the screen has one tab
 * row instead of two.
 */
export const TabbarSlot = createContext<HTMLElement | null>(null);
export const useTabbarSlot = () => useContext(TabbarSlot);
