import { Image, StyleSheet, View } from "react-native";

/**
 * Card background artwork. It is never stretched: `cover` scales the picture to fill the card and
 * crops whatever overflows, so the shapes keep their proportions at any size. The image must be
 * given the card's full width and height, or the web build draws it at its own pixel size.
 */
export function CardPattern() {
  return (
    <View pointerEvents="none" style={s.fill}>
      <Image
        source={require("@/assets/event-brand/card-background.png")}
        resizeMode="cover"
        style={[s.fill, { resizeMode: "cover" }]}
      />
    </View>
  );
}

const s = StyleSheet.create({
  fill: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    width: "100%",
    height: "100%",
  },
});
