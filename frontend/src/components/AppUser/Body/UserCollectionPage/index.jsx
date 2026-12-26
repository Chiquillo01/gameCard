import styles from './userCollectionPage.module.css';
import PageTitle from '../Generic/PageTitle';
import CardsCollectedDisplay from '../CreateNewDeck/CardsCollectedDisplay';
import { useEffect, useState } from 'react';
import { fetchUserCollection } from '../../../../lib/utils/apiUserCollection';
import { errorToast } from '../../../../lib/toastify/toast';

const UserCollectionPage = () => {
  const [userCards, setUserCards] = useState([]);

  useEffect(() => {
    getUserCards();
  }, []);

  const getUserCards = async () => {
    try {
      const response = await fetchUserCollection();
      const cards = response.map(({ cardId, amount }) => ({ ...cardId, id: cardId._id, amount: amount }));
      // First view: by card number, the order the cards were created in (not the order they were obtained).
      setUserCards(cards.sort((a, b) => a.number - b.number));
    } catch (e) {
      if (e.status === 404) {
        errorToast('Recurso no existe');
      } else {
        errorToast('Error interno del servidor');
      }
    }
  };

  return (
    <div className={styles.bodyUserCollectionPageContainer}>
      <PageTitle title='Tu Colección' showAddIcon={false} showSercher={false} />
      <div className={styles.cardsCollectedWrapper}>
        <CardsCollectedDisplay cards={Array.isArray(userCards) ? userCards : []} addCard={false} />
      </div>
    </div>
  );
};

export default UserCollectionPage;
