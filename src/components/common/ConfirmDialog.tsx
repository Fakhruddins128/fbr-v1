import React from 'react';
import {
  Alert,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  List,
  ListItem,
  ListItemText,
  Typography
} from '@mui/material';

/** How many names to list before summarising the rest. */
const NAMES_SHOWN = 8;

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  /** What is about to happen, in one sentence. */
  message: React.ReactNode;
  /**
   * The records this will affect, so the user can check them before agreeing.
   * A confirmation that does not say what it is about to delete is only a
   * speed bump.
   */
  names?: string[];
  /** Shown as a warning: anything the user cannot undo afterwards. */
  warning?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Styles the confirm button as destructive and keeps focus off it. */
  destructive?: boolean;
  /** Disables both buttons and shows a spinner while the action runs. */
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/**
 * A confirmation step for an action that cannot be taken back.
 *
 * Deliberately not `window.confirm`: that cannot list what is affected, cannot
 * say whether the deletion is permanent, is suppressible by the browser, and
 * blocks the whole page while it is open.
 */
export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({
  open,
  title,
  message,
  names,
  warning,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive = false,
  busy = false,
  onConfirm,
  onCancel
}) => {
  const shown = names ? names.slice(0, NAMES_SHOWN) : [];
  const hidden = names ? names.length - shown.length : 0;

  return (
    <Dialog
      open={open}
      // A stray click or Escape must not run a destructive action, but it must
      // still be possible to back out while nothing is in flight.
      onClose={busy ? undefined : onCancel}
      maxWidth="xs"
      fullWidth
      aria-labelledby="confirm-dialog-title"
    >
      <DialogTitle id="confirm-dialog-title">{title}</DialogTitle>
      <DialogContent>
        <DialogContentText component="div">{message}</DialogContentText>

        {shown.length > 0 && (
          <List dense sx={{ mt: 1, maxHeight: 220, overflowY: 'auto' }}>
            {shown.map((name, index) => (
              <ListItem key={`${name}-${index}`} disableGutters sx={{ py: 0 }}>
                <ListItemText
                  primary={name || '(no name)'}
                  primaryTypographyProps={{ variant: 'body2' }}
                />
              </ListItem>
            ))}
          </List>
        )}

        {hidden > 0 && (
          <Typography variant="body2" color="text.secondary">
            and {hidden} more
          </Typography>
        )}

        {warning && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            {warning}
          </Alert>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onCancel} disabled={busy} autoFocus={destructive}>
          {cancelLabel}
        </Button>
        <Button
          onClick={onConfirm}
          color={destructive ? 'error' : 'primary'}
          variant="contained"
          disabled={busy}
          startIcon={busy ? <CircularProgress size={16} color="inherit" /> : undefined}
        >
          {confirmLabel}
        </Button>
      </DialogActions>
    </Dialog>
  );
};

export default ConfirmDialog;
