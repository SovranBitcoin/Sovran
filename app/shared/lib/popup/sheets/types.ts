type CustomSheetFooterButton = {
  testID?: string;
  label: string;
  onPress: () => void;
  variant?: 'primary' | 'tertiary';
  isDisabled?: boolean;
};

export type CustomSheetFooterConfig = {
  buttons: CustomSheetFooterButton[];
};

export type CustomSheetSharedProps = {
  close: () => void;
  /** Run once this sheet has finished closing (its exit animation landed, or
   *  a newer sheet replaced it): for work that must not start over it. */
  whenClosed: (afterClosed: () => void) => void;
  setFooterConfig: (config: CustomSheetFooterConfig | null) => void;
};
