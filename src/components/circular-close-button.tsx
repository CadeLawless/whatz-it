import {
  Pressable,
  type StyleProp,
  StyleSheet,
  View,
  type ViewStyle,
} from 'react-native';

type CircularCloseButtonProps = {
  accessibilityLabel: string;
  appearance?: 'overlay' | 'sheet';
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
};

export function CircularCloseButton({
  accessibilityLabel,
  appearance = 'overlay',
  onPress,
  style,
}: CircularCloseButtonProps) {
  const isSheet = appearance === 'sheet';

  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      hitSlop={8}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        isSheet && styles.sheetButton,
        style,
        pressed && styles.pressed,
      ]}
    >
      <View accessibilityElementsHidden style={[styles.icon, isSheet && styles.sheetIcon]}>
        <View style={[styles.stroke, isSheet && styles.sheetStroke, styles.forwardStroke]} />
        <View style={[styles.stroke, isSheet && styles.sheetStroke, styles.backwardStroke]} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 24,
    backgroundColor: 'rgba(0, 0, 0, 0.62)',
    zIndex: 20,
    elevation: 20,
  },
  icon: {
    width: 28,
    height: 28,
    justifyContent: 'center',
    alignItems: 'center',
  },
  stroke: {
    position: 'absolute',
    width: 28,
    height: 3,
    borderRadius: 2,
    backgroundColor: '#FFFFFF',
  },
  forwardStroke: { transform: [{ rotate: '45deg' }] },
  backwardStroke: { transform: [{ rotate: '-45deg' }] },
  sheetButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(100, 116, 139, 0.11)',
    elevation: 0,
  },
  sheetIcon: {
    width: 22,
    height: 22,
  },
  sheetStroke: { width: 22, height: 2.5, backgroundColor: '#64748B' },
  pressed: { opacity: 0.7, transform: [{ scale: 0.96 }] },
});
