export interface SafeAreaInsets {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export function safeAreaPadding(insets?: SafeAreaInsets): {
  paddingTop: number;
  paddingRight: number;
  paddingBottom: number;
  paddingLeft: number;
} {
  return {
    paddingTop: 14 + (insets?.top ?? 0),
    paddingRight: 16 + (insets?.right ?? 0),
    paddingBottom: 16 + (insets?.bottom ?? 0),
    paddingLeft: 16 + (insets?.left ?? 0),
  };
}
